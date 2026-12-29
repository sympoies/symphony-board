use super::ReqwestResponse;
use futures_util::stream;
use std::io;

fn response(
    chunks: impl futures_util::Stream<Item = io::Result<Vec<u8>>> + Send + 'static,
) -> ReqwestResponse {
    let body = reqwest::Body::wrap_stream(chunks);
    let response = http::Response::builder()
        .header("content-encoding", "gzip")
        .body(body)
        .unwrap();
    ReqwestResponse::new(response.into())
}

#[tokio::test]
async fn page_reads_depend_on_bytes_not_frames() {
    let bytes: Vec<u8> = (0..251).cycle().take(1024 * 1024 + 7).collect();
    for size in [16384, 7901, 600000] {
        let chunks: Vec<_> = bytes.chunks(size).map(|part| Ok(part.to_vec())).collect();
        let body = response(stream::iter(chunks));
        let mut actual = Vec::new();
        let mut reads = Vec::new();
        while let Some(chunk) = body.read_chunk().await.unwrap() {
            reads.push(chunk.len());
            actual.extend(chunk);
        }
        assert_eq!(actual, bytes);
        assert_eq!(reads.len(), 5);
        assert_eq!(reads, [262144, 262144, 262144, 262144, 7]);
    }
}

#[tokio::test]
async fn partial_page_does_not_hide_a_network_error() {
    let body = response(stream::iter([
        Ok(vec![1; 16384]),
        Err(io::Error::other("interrupted")),
    ]));
    assert!(matches!(
        body.read_chunk().await,
        Err(super::Error::Network(_))
    ));
}

#[tokio::test]
async fn cancel_interrupts_a_partial_page() {
    use futures_util::StreamExt;
    let body = response(stream::iter([Ok(vec![1; 16384])]).chain(stream::pending()));
    let read = body.read_chunk();
    tokio::pin!(read);
    assert!(futures_util::poll!(&mut read).is_pending());
    body.cancel();
    assert!(matches!(read.await, Err(super::Error::RequestCanceled)));
}
