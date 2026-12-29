# Netron streams

`NetronReadableStream`, `NetronWritableStream`, `StreamReference`, and `isNetronStream` are exported through `@omnitron-dev/titan/netron`. Stream references allow RPC calls to carry streams associated with a peer.

[Readable streams](readable-stream.ts) receive ordered chunks and track completion. [Writable streams](writable-stream.ts) send indexed chunks and terminal signals. Both maintain peer-owned stream records and enforce limits on concurrent streams.

An indexed final packet may carry data or a null end marker. The receiver waits for all previous indexes and delivers each index once. It resumes delivery on reader demand after backpressure. The queue behind gaps or a paused reader is limited to 10,000 packets and 16 MiB in addition to the Readable high-water mark. Exceeding either limit terminates the stream with a backpressure error.

Live streams may remain idle until a final packet arrives. Missing segments after that packet are subject to the same inactivity timeout as finite streams. Duplicates never extend the timeout. Either stream constructor accepts an `AbortSignal`. Cancelling a sender releases a blocked pipe and requests iterator cleanup even while the source is waiting for data. Handle errors, release streams that are no longer consumed, and stop the owning peer during shutdown.

| Source | Responsibility |
| --- | --- |
| [Stream reference](stream-reference.ts) | Serializable stream identity |
| [Reference registration](register-stream-reference.ts) | Serializer integration |
| [Readable implementation](readable-stream.ts) | Buffering, ordering, and receive-side cleanup |
| [Writable implementation](writable-stream.ts) | Sending, completion, and teardown |

[Writable teardown tests](../../../test/netron/writable-stream-teardown.spec.ts) cover terminal signals and failures. Browser streaming behavior is exercised in [integration tests](../../../../netron-browser/tests/integration/streaming.test.ts). Use those paths when changing cross-peer behavior.
