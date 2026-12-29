// Copyright 2019-2023 Tauri Programme within The Commons Conservancy
// SPDX-License-Identifier: Apache-2.0
// SPDX-License-Identifier: MIT

use std::{
    any::type_name,
    borrow::Cow,
    future::Future,
    pin::Pin,
    str::FromStr,
    sync::{Arc, Mutex},
    time::Duration,
};

use http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, header};
use reqwest::{NoProxy, redirect::Policy};
use serde::{Deserialize, Serialize, de::Error as _};
use tauri::{
    Manager, ResourceId, ResourceTable, Runtime, State, Webview,
    async_runtime::Mutex as AsyncMutex,
    command,
    ipc::{CommandScope, GlobalScope, InvokeBody},
};
use tokio::sync::{
    oneshot::{Receiver, Sender, channel},
    watch,
};

use crate::{
    Error, Http, Result,
    scope::{Entry, Scope},
};

const HTTP_USER_AGENT: &str = concat!(env!("CARGO_PKG_NAME"), "/", env!("CARGO_PKG_VERSION"),);

/// Matches the default [`reqwest`] redirect policy, used when the frontend does not
/// configure `maxRedirections`.
const DEFAULT_MAX_REDIRECTIONS: usize = 10;

fn is_bodyless_response(method: &Method, status: StatusCode) -> bool {
    method == Method::HEAD
        || matches!(
            status,
            StatusCode::NO_CONTENT | StatusCode::RESET_CONTENT | StatusCode::NOT_MODIFIED
        )
}

// Removing this per-page token invalidates requests still being prepared.
struct HttpPage;
impl tauri::Resource for HttpPage {}

impl HttpPage {
    /// Returns the webview's current page token, creating one after a navigation
    /// closed the previous token.
    fn current<R: Runtime>(state: &Http, webview: &Webview<R>) -> (ResourceId, Arc<Self>) {
        let mut pages = state.pages.lock().unwrap();
        let mut resources = webview.resources_table();

        // A stale rid (closed by navigation, or left by a closed webview whose label
        // was reused) is not an `HttpPage` in this table, so it is replaced below.
        if let Some(&rid) = pages.get(webview.label())
            && let Ok(page) = resources.get::<Self>(rid)
        {
            return (rid, page);
        }

        let page = Arc::new(Self);
        let rid = resources.add_arc(page.clone());
        pages.insert(webview.label().to_string(), rid);
        (rid, page)
    }
}

pub(crate) fn cancel_all_requests<R: Runtime>(webview: &Webview<R>) {
    let mut resources = webview.resources_table();
    let rids: Vec<_> = resources
        .names()
        .filter_map(|(rid, name)| {
            (name == type_name::<HttpPage>()
                || name == type_name::<FetchRequest>()
                || name == type_name::<ReqwestResponse>())
            .then_some(rid)
        })
        .collect();
    for rid in rids {
        let _ = resources.close(rid);
    }
}

#[cfg(test)]
#[path = "body_tests.rs"]
mod body_tests;

const PAGE_BYTES: usize = 256 * 1024;

struct Body {
    response: reqwest::Response,
    pending: bytes::Bytes,
}

impl Body {
    async fn read(&mut self) -> Result<Option<Vec<u8>>> {
        // Leave ordinary streams responsive. Android requests gzip for range
        // downloads and decompresses in the WebView, after this boundary.
        if self
            .response
            .headers()
            .get(header::CONTENT_ENCODING)
            .is_none_or(|v| v != "gzip")
        {
            return Ok(self.response.chunk().await?.map(Into::into));
        }

        // Include space for fetch_read_body's trailing status byte, even
        // when the first bytes come from the previous read's remainder.
        let size = self.response.content_length().unwrap_or(PAGE_BYTES as u64);
        let mut page = Vec::with_capacity(size.min(PAGE_BYTES as u64) as usize + 1);
        while page.len() < PAGE_BYTES {
            if self.pending.is_empty() {
                let Some(chunk) = self.response.chunk().await? else {
                    break;
                };
                self.pending = chunk;
            }
            let n = self.pending.len().min(PAGE_BYTES - page.len());
            page.extend_from_slice(&self.pending.split_to(n));
        }
        Ok((!page.is_empty()).then_some(page))
    }
}

struct ReqwestResponse {
    response: AsyncMutex<Option<Body>>,
    cancel_tx: watch::Sender<bool>,
}

impl ReqwestResponse {
    fn new(response: reqwest::Response) -> Self {
        let (cancel_tx, _) = watch::channel(false);
        Self {
            response: AsyncMutex::new(Some(Body {
                response,
                pending: bytes::Bytes::new(),
            })),
            cancel_tx,
        }
    }

    fn cancel(&self) {
        self.cancel_tx.send_replace(true);
        // A pending read holds this lock and will release the response when it
        // observes cancellation. Otherwise, release it immediately.
        if let Ok(mut response) = self.response.try_lock() {
            response.take();
        }
    }

    async fn read_chunk(&self) -> Result<Option<Vec<u8>>> {
        let mut cancel_rx = self.cancel_tx.subscribe();
        let mut response = self.response.lock().await;

        // Cancellation may have happened before subscribing or while waiting for the lock.
        if *cancel_rx.borrow() {
            response.take();
            return Err(Error::RequestCanceled);
        }

        let body = response.as_mut().ok_or(Error::RequestCanceled)?;
        let result = tokio::select! {
            biased;
            _ = cancel_rx.changed() => Err(Error::RequestCanceled),
            chunk = body.read() => chunk,
        };

        match result {
            Ok(Some(chunk)) => Ok(Some(chunk)),
            result => {
                response.take();
                result.map(|_| None)
            }
        }
    }
}

impl tauri::Resource for ReqwestResponse {
    fn close(self: Arc<Self>) {
        self.cancel();
    }
}

type CancelableResponseResult = Result<reqwest::Response>;
type CancelableResponseFuture =
    Pin<Box<dyn Future<Output = CancelableResponseResult> + Send + Sync>>;

struct FetchRequest {
    inner: Mutex<FetchRequestInner>,
    method: Method,
}

struct FetchRequestInner {
    pending: Option<(CancelableResponseFuture, Receiver<()>)>,
    abort_tx: Option<Sender<()>>,
}

impl FetchRequest {
    fn new(fut: CancelableResponseFuture, method: Method) -> Self {
        let (abort_tx, abort_rx) = channel();
        Self {
            inner: Mutex::new(FetchRequestInner {
                pending: Some((fut, abort_rx)),
                abort_tx: Some(abort_tx),
            }),
            method,
        }
    }

    fn take_pending(&self) -> Result<(CancelableResponseFuture, Receiver<()>)> {
        self.inner
            .lock()
            .unwrap()
            .pending
            .take()
            .ok_or(Error::RequestCanceled)
    }

    fn cancel(&self) {
        let (pending, abort_tx) = {
            let mut inner = self.inner.lock().unwrap();
            (inner.pending.take(), inner.abort_tx.take())
        };
        if let Some(abort_tx) = abort_tx {
            let _ = abort_tx.send(());
        }
        // If sending has not started, release the future here rather than waiting
        // for a fetch_send call that may never arrive.
        drop(pending);
    }
}

impl tauri::Resource for FetchRequest {
    fn close(self: Arc<Self>) {
        self.cancel();
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchResponse {
    status: u16,
    status_text: String,
    headers: Vec<(String, String)>,
    url: String,
    rid: ResourceId,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)] //feature flags shoudln't affect api
pub struct DangerousSettings {
    accept_invalid_certs: bool,
    accept_invalid_hostnames: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientConfig {
    method: String,
    url: url::Url,
    headers: Vec<(String, String)>,
    connect_timeout: Option<u64>,
    max_redirections: Option<usize>,
    proxy: Option<Proxy>,
    danger: Option<DangerousSettings>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Proxy {
    all: Option<UrlOrConfig>,
    http: Option<UrlOrConfig>,
    https: Option<UrlOrConfig>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(untagged)]
pub enum UrlOrConfig {
    Url(String),
    Config(ProxyConfig),
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyConfig {
    url: String,
    basic_auth: Option<BasicAuth>,
    no_proxy: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct BasicAuth {
    username: String,
    password: String,
}

#[inline]
fn proxy_creator(
    url_or_config: UrlOrConfig,
    proxy_fn: fn(String) -> reqwest::Result<reqwest::Proxy>,
) -> reqwest::Result<reqwest::Proxy> {
    match url_or_config {
        UrlOrConfig::Url(url) => Ok(proxy_fn(url)?),
        UrlOrConfig::Config(ProxyConfig {
            url,
            basic_auth,
            no_proxy,
        }) => {
            let mut proxy = proxy_fn(url)?;
            if let Some(basic_auth) = basic_auth {
                proxy = proxy.basic_auth(&basic_auth.username, &basic_auth.password);
            }
            if let Some(no_proxy) = no_proxy {
                proxy = proxy.no_proxy(NoProxy::from_string(&no_proxy));
            }
            Ok(proxy)
        }
    }
}

fn attach_proxy(
    proxy: Proxy,
    mut builder: reqwest::ClientBuilder,
) -> crate::Result<reqwest::ClientBuilder> {
    let Proxy { all, http, https } = proxy;

    if let Some(all) = all {
        let proxy = proxy_creator(all, reqwest::Proxy::all)?;
        builder = builder.proxy(proxy);
    }

    if let Some(http) = http {
        let proxy = proxy_creator(http, reqwest::Proxy::http)?;
        builder = builder.proxy(proxy);
    }

    if let Some(https) = https {
        let proxy = proxy_creator(https, reqwest::Proxy::https)?;
        builder = builder.proxy(proxy);
    }

    Ok(builder)
}

/// Builds the redirect policy for the request.
///
/// When `scope` is [`Some`], **every** hop is checked against it. Validating only the URL the
/// frontend asked for is not enough: a server on an allowed origin can answer with a redirect to
/// any other origin (an open redirect, or a server the attacker controls), and following it would
/// give the webview access to a URL the scope denies.
///
/// That check is opt-in through the `scopeRedirects` configuration because it breaks applications
/// that rely on being redirected outside of their scope.
// TODO(v3): always check the scope and take it by value instead of `Option`
fn redirect_policy(scope: Option<Scope>, max_redirections: Option<usize>) -> Policy {
    if max_redirections == Some(0) {
        return Policy::none();
    }

    let max_redirections = max_redirections.unwrap_or(DEFAULT_MAX_REDIRECTIONS);

    let Some(scope) = scope else {
        return Policy::limited(max_redirections);
    };

    Policy::custom(move |attempt| {
        // the first URL in `previous` is the initial request, so it must be excluded
        if attempt.previous().len() > max_redirections {
            attempt.error("too many redirects")
        } else if scope.is_allowed(attempt.url()) {
            attempt.follow()
        } else {
            let url = attempt.url().clone();
            attempt.error(Error::UrlNotAllowed(url))
        }
    })
}

/// [`reqwest`] wraps the error returned by the redirect policy, and its `Display` impl does not
/// include the source, so we unwrap our own scope error to keep the reason visible to the frontend.
fn map_request_error(error: reqwest::Error) -> Error {
    if error.is_redirect() {
        let mut source = std::error::Error::source(&error);
        while let Some(err) = source {
            if let Some(Error::UrlNotAllowed(url)) = err.downcast_ref::<Error>() {
                return Error::UrlNotAllowed(url.clone());
            }
            source = err.source();
        }
    }

    Error::Network(error)
}

/// IPC header carrying the percent-encoded JSON [`ClientConfig`].
const CLIENT_CONFIG_HEADER: &str = "client-config";

/// Reads the options from the IPC header.
fn read_client_config(headers: &HeaderMap) -> serde_json::Result<ClientConfig> {
    let header = headers
        .get(CLIENT_CONFIG_HEADER)
        .ok_or_else(|| serde_json::Error::custom("missing client-config header"))?;
    let header: Cow<'_, [u8]> = percent_encoding::percent_decode(header.as_bytes()).into();
    serde_json::from_slice(&header)
}

#[command]
pub async fn fetch<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Http>,
    request: tauri::ipc::Request<'_>,
    command_scope: CommandScope<Entry>,
    global_scope: GlobalScope<Entry>,
) -> crate::Result<ResourceId> {
    // Navigation invalidates this token, including while a request is being prepared.
    let (page_rid, page) = HttpPage::current(&state, &webview);

    let ClientConfig {
        method,
        url,
        headers: headers_raw,
        connect_timeout,
        max_redirections,
        proxy,
        danger,
    } = read_client_config(request.headers())?;

    // Even though JS sends a raw payload, Android and the `postMessage` fallback deliver it
    // as a JSON array of numbers.
    let data = match request.body() {
        InvokeBody::Raw(data) => data.clone(),
        InvokeBody::Json(data) => Vec::<u8>::deserialize(data)?,
    };
    let data = if data.is_empty() { None } else { Some(data) };

    let scheme = url.scheme();
    let method = Method::from_bytes(method.as_bytes())?;

    let mut headers = HeaderMap::new();
    for (h, v) in headers_raw {
        let name = HeaderName::from_str(&h)?;
        #[cfg(not(feature = "unsafe-headers"))]
        if is_unsafe_header(&name) {
            #[cfg(debug_assertions)]
            {
                eprintln!(
                    "[\x1b[33mWARNING\x1b[0m] Skipping {name} header as it is a forbidden header per fetch spec https://fetch.spec.whatwg.org/#terminology-headers"
                );
                eprintln!(
                    "[\x1b[33mWARNING\x1b[0m] if keeping the header is a desired behavior, you can enable `unsafe-headers` feature flag in your Cargo.toml"
                );
            }
            continue;
        }

        headers.append(name, byte_string_to_header_value(&v)?);
    }

    let fut: CancelableResponseFuture = match scheme {
        "http" | "https" => {
            let scope = Scope::new(
                command_scope
                    .allows()
                    .iter()
                    .chain(global_scope.allows())
                    .cloned()
                    .collect(),
                command_scope
                    .denies()
                    .iter()
                    .chain(global_scope.denies())
                    .cloned()
                    .collect(),
            );

            if !scope.is_allowed(&url) {
                return Err(Error::UrlNotAllowed(url));
            }

            let mut builder = reqwest::ClientBuilder::new();

            if let Some(danger_config) = danger {
                #[cfg(not(feature = "dangerous-settings"))]
                {
                    #[cfg(debug_assertions)]
                    {
                        eprintln!(
                            "[\x1b[33mWARNING\x1b[0m] using dangerous settings requires `dangerous-settings` feature flag in your Cargo.toml"
                        );
                    }
                    let _ = danger_config;
                    return Err(Error::DangerousSettings);
                }
                #[cfg(feature = "dangerous-settings")]
                {
                    builder = builder
                        .danger_accept_invalid_certs(danger_config.accept_invalid_certs)
                        .danger_accept_invalid_hostnames(danger_config.accept_invalid_hostnames)
                }
            }

            if let Some(timeout) = connect_timeout {
                builder = builder.connect_timeout(Duration::from_millis(timeout));
            }

            let scope = state.config.scope_redirects.then_some(scope);
            builder = builder.redirect(redirect_policy(scope, max_redirections));

            if let Some(proxy_config) = proxy {
                builder = attach_proxy(proxy_config, builder)?;
            }

            #[cfg(feature = "cookies")]
            {
                builder = builder.cookie_provider(state.cookies_jar.clone());
            }

            let mut request = builder.build()?.request(method.clone(), url);

            // POST and PUT requests should always have a 0 length content-length,
            // if there is no body. https://fetch.spec.whatwg.org/#http-network-or-cache-fetch
            if data.is_none() && matches!(method, Method::POST | Method::PUT) {
                headers.append(header::CONTENT_LENGTH, HeaderValue::from_str("0")?);
            }

            if headers.contains_key(header::RANGE) {
                // https://fetch.spec.whatwg.org/#http-network-or-cache-fetch step 18
                // If httpRequest's header list contains `Range`, then append (`Accept-Encoding`, `identity`)
                headers.append(header::ACCEPT_ENCODING, HeaderValue::from_str("identity")?);
            }

            if !headers.contains_key(header::USER_AGENT) {
                headers.append(header::USER_AGENT, HeaderValue::from_str(HTTP_USER_AGENT)?);
            }

            // ensure we have an Origin header set
            if (cfg!(not(feature = "unsafe-headers")) || !headers.contains_key(header::ORIGIN))
                && let Ok(url) = webview.url()
            {
                // The url crate returns OpaqueOrigin for tauri://localhost which serializes to "null"
                let origin = if url.scheme() == "tauri" {
                    "tauri://localhost".to_string()
                } else {
                    url.origin().ascii_serialization()
                };
                headers.append(header::ORIGIN, HeaderValue::from_str(&origin)?);
            }

            // In case empty origin is passed, remove it. Some services do not like Origin header
            // so this way we can remove it in explicit way. The default behaviour is still to set it
            if cfg!(feature = "unsafe-headers")
                && headers.get(header::ORIGIN) == Some(&HeaderValue::from_static(""))
            {
                headers.remove(header::ORIGIN);
            };

            if let Some(data) = data {
                request = request.body(data);
            }

            request = request.headers(headers);

            #[cfg(feature = "tracing")]
            tracing::trace!("{:?}", request);

            let fut = async move { request.send().await.map_err(map_request_error) };

            Box::pin(fut)
        }
        "data" => {
            let data_url =
                data_url::DataUrl::process(url.as_str()).map_err(|_| Error::DataUrlError)?;
            let (body, _) = data_url
                .decode_to_vec()
                .map_err(|_| Error::DataUrlDecodeError)?;

            let response = http::Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, data_url.mime_type().to_string())
                .body(reqwest::Body::from(body))?;

            #[cfg(feature = "tracing")]
            tracing::trace!("{:?}", response);

            let fut = async move { Ok(reqwest::Response::from(response)) };
            Box::pin(fut)
        }
        _ => return Err(Error::SchemeNotSupport(scheme.to_string())),
    };

    // Reject requests prepared for a page that navigated away before registration.
    let mut resources = webview.resources_table();
    let current = resources
        .get::<HttpPage>(page_rid)
        .map_err(|_| Error::RequestCanceled)?;
    if !Arc::ptr_eq(&current, &page) {
        return Err(Error::RequestCanceled);
    }

    Ok(resources.add(FetchRequest::new(fut, method)))
}

/// Closes `rid` only if it is one of this plugin's requests or responses, so the
/// cancel commands cannot close resources that belong to other APIs.
fn close_http_resource(
    resources: &mut ResourceTable,
    rid: ResourceId,
    allow_request: bool,
) -> Result<()> {
    let is_request = allow_request && resources.get::<FetchRequest>(rid).is_ok();
    if !is_request {
        resources.get::<ReqwestResponse>(rid)?;
    }
    resources.close(rid)?;
    Ok(())
}

#[command]
pub fn fetch_cancel<R: Runtime>(webview: Webview<R>, rid: ResourceId) -> crate::Result<()> {
    // The response reuses the request's rid, so this cancels either one.
    close_http_resource(&mut webview.resources_table(), rid, true)
}

// Header values are byte strings. Decode as ISO-8859-1 so the raw bytes survive
// as a valid ByteString for `new Headers()` on the JS side.
fn header_value_to_byte_string(value: &HeaderValue) -> String {
    value.as_bytes().iter().map(|&b| b as char).collect()
}

// The inverse of `header_value_to_byte_string`: a ByteString from `Headers` on the
// JS side carries one byte per char, so send those bytes as-is like a browser does.
// Values with chars above U+00FF can't come from `Headers`; keep encoding those as UTF-8.
fn byte_string_to_header_value(value: &str) -> crate::Result<HeaderValue> {
    let bytes = value
        .chars()
        .map(|c| u8::try_from(c).ok())
        .collect::<Option<Vec<u8>>>();
    Ok(match bytes {
        Some(bytes) => HeaderValue::from_bytes(&bytes)?,
        None => HeaderValue::from_str(value)?,
    })
}

#[command]
pub async fn fetch_send<R: Runtime>(
    webview: Webview<R>,
    rid: ResourceId,
) -> crate::Result<FetchResponse> {
    let (req, (mut fut, abort_rx)) = {
        let resources_table = webview.resources_table();
        let req = resources_table.get::<FetchRequest>(rid)?;
        let pending = req.take_pending()?;
        (req, pending)
    };

    let res = tokio::select! {
        biased;
        _ = abort_rx => Err(Error::RequestCanceled),
        res = fut.as_mut() => res,
    };

    let response = res.and_then(|res| {
        #[cfg(feature = "tracing")]
        tracing::trace!("{:?}", res);

        let status = res.status();
        // The JavaScript Response constructor only accepts statuses from 200 to 599.
        if !(200..=599).contains(&status.as_u16()) {
            return Err(Error::InvalidResponseStatus(status.as_u16()));
        }

        let url = res.url().to_string();
        let mut headers = Vec::new();
        for (key, val) in res.headers().iter() {
            headers.push((key.as_str().into(), header_value_to_byte_string(val)));
        }

        let metadata = FetchResponse {
            status: status.as_u16(),
            status_text: status.canonical_reason().unwrap_or_default().to_string(),
            headers,
            url,
            rid,
        };
        Ok((res, metadata))
    });

    let mut resources_table = webview.resources_table();
    let current = resources_table
        .get::<FetchRequest>(rid)
        .map_err(|_| Error::RequestCanceled)?;
    if !Arc::ptr_eq(&current, &req) {
        return Err(Error::RequestCanceled);
    }

    match response {
        Ok((res, metadata)) => {
            if is_bodyless_response(&req.method, res.status()) {
                // No body reader will consume or cancel this response.
                let _ = resources_table.close(rid);
            } else {
                // Keep cancellation valid across the request-to-response transition.
                resources_table.replace(rid, ReqwestResponse::new(res));
            }
            Ok(metadata)
        }
        Err(error) => {
            let _ = resources_table.close(rid);
            Err(error)
        }
    }
}

#[command]
pub async fn fetch_read_body<R: Runtime>(
    webview: Webview<R>,
    rid: ResourceId,
) -> crate::Result<tauri::ipc::Response> {
    let res = {
        let resources_table = webview.resources_table();
        resources_table.get::<ReqwestResponse>(rid)?
    };

    let result = res.read_chunk().await;
    if !matches!(&result, Ok(Some(_))) {
        let mut resources_table = webview.resources_table();
        if let Ok(current) = resources_table.get::<ReqwestResponse>(rid)
            && Arc::ptr_eq(&current, &res)
        {
            let _ = resources_table.close(rid);
        }
    }

    let Some(mut chunk) = result? else {
        // return a response with a single byte to indicate that the body is empty
        return Ok(tauri::ipc::Response::new(vec![1]));
    };

    // append a 0 byte to indicate that the body is not empty
    chunk.push(0);

    Ok(tauri::ipc::Response::new(chunk))
}

#[command]
pub async fn fetch_cancel_body<R: Runtime>(
    webview: Webview<R>,
    rid: ResourceId,
) -> crate::Result<()> {
    close_http_resource(&mut webview.resources_table(), rid, false)
}

// forbidden headers per fetch spec https://fetch.spec.whatwg.org/#terminology-headers
#[cfg(not(feature = "unsafe-headers"))]
fn is_unsafe_header(header: &HeaderName) -> bool {
    matches!(
        *header,
        header::ACCEPT_CHARSET
            | header::ACCEPT_ENCODING
            | header::ACCESS_CONTROL_REQUEST_HEADERS
            | header::ACCESS_CONTROL_REQUEST_METHOD
            | header::CONNECTION
            | header::CONTENT_LENGTH
            | header::COOKIE
            | header::DATE
            | header::DNT
            | header::EXPECT
            | header::HOST
            | header::ORIGIN
            | header::REFERER
            | header::SET_COOKIE
            | header::TE
            | header::TRAILER
            | header::TRANSFER_ENCODING
            | header::UPGRADE
            | header::VIA
    ) || {
        let lower = header.as_str().to_lowercase();
        lower.starts_with("proxy-") || lower.starts_with("sec-")
    }
}
