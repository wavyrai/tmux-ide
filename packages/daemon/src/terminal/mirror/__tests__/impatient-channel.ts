import { MirrorControlChannel, type AtomicPaneSnapshotCollector } from "../control-channel.ts";

/** Its next `late` captures get 60 ms instead of 5 s, as on a very busy machine. */
export class ImpatientChannel extends MirrorControlChannel {
  static late = 0;
  override armAtomicPaneSnapshotCollector(
    spec: AtomicPaneSnapshotCollector,
    timeoutMs: number,
  ): boolean {
    const late = spec.kind !== "pause" && ImpatientChannel.late > 0;
    if (late) ImpatientChannel.late -= 1;
    return super.armAtomicPaneSnapshotCollector(spec, late ? Math.min(timeoutMs, 60) : timeoutMs);
  }
}
