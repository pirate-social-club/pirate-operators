// N's own file, unchanged: the ports of the Live page. It loads the recorder, live-capture.ts, by itself.
import { browserLivePorts } from "../../apps/web/src/media/live-host-ports.ts";
const ports = browserLivePorts(() => "0".repeat(64)) as any;
const said = async (work: () => Promise<unknown>) => { try { await work(); return "accepted"; } catch (e) { return e instanceof Error ? e.message : String(e); } };
const text = (b: ArrayBuffer) => { let s = ""; const u = new Uint8Array(b); for (let i = 0; i < u.length; i += 32768) s += String.fromCharCode(...u.subarray(i, i + 32768)); return btoa(s); };
(globalThis as any).checkOnly = async () => said(async () => ports.checkCapture(await ports.openPreview({ facingMode: "user", audio: true })));
(globalThis as any).all = async (seconds: number) => {
  const open = () => ports.openPreview({ facingMode: "user", audio: true }) as Promise<MediaStream>;
  const stream = await open(), v = stream.getVideoTracks()[0]!, a = stream.getAudioTracks()[0]!;
  const out: any = { secure: isSecureContext, video: v.getSettings(), audio: a.getSettings(), check: await said(() => ports.checkCapture(stream)) };
  const mute = await open(); mute.getAudioTracks().forEach(t => { t.stop(); mute.removeTrack(t); });
  out.noSound = await said(() => ports.checkCapture(mute)); mute.getTracks().forEach(t => t.stop());
  const ended = await open(); ended.getTracks().forEach(t => t.stop());
  out.endedTracks = await said(() => ports.checkCapture(ended));
  const files: Record<string, string> = {}, order: string[] = [];
  out.recording = await said(async () => {
    const session = await ports.startCapture({ stream, singleRendition: true, upload: async (path: string, body: ArrayBuffer) => { files[path] = text(body); order.push(path); } });
    await Promise.race([new Promise(r => setTimeout(r, seconds * 1000)), session.error]);
    await session.stop();
  });
  stream.getTracks().forEach(t => t.stop());
  return { out, files, order };
};
document.title = "ready";
