-- A store has one logical full sweep, even while incremental runs use the writer.
CREATE TABLE full_sweep_progress (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  progress TEXT NOT NULL
);
