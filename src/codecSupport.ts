/**
 * What the browser can actually decode.
 *
 * A local `.mp4` can hold MPEG-4 Part 2 ("mp4v"). Chrome and Edge demux that
 * file happily — duration, resolution and AAC audio all work — but ship no
 * decoder for the video track, so the picture stays black and no `error` event
 * ever fires. ffprobe already reports the codec name, so the player can explain
 * the black frame instead of pretending playback is fine.
 */

interface CodecNote {
  /** Printed in the notice, e.g. "MPEG-4 Part 2（DivX/Xvid）". */
  label: string;
}

/**
 * Codecs no mainstream browser ships a decoder for. Anything missing from this
 * map is left alone: h264, hevc, vp8, vp9, av1 and theora are deliberately
 * absent, and warning about an exotic-but-playable codec is worse than silence.
 */
const UNPLAYABLE_CODECS: Record<string, CodecNote> = {
  mpeg4: { label: "MPEG-4 Part 2（DivX/Xvid）" },
  mpeg2video: { label: "MPEG-2" },
  mpeg1video: { label: "MPEG-1" },
  msmpeg4v2: { label: "MPEG-4 v2（旧式 DivX）" },
  msmpeg4v3: { label: "MPEG-4 v3（旧式 DivX）" },
  wmv1: { label: "WMV 7" },
  wmv2: { label: "WMV 8" },
  wmv3: { label: "WMV 9" },
  vc1: { label: "VC-1" },
  h263: { label: "H.263" },
  rv10: { label: "RealVideo 1" },
  rv20: { label: "RealVideo 2" },
  rv30: { label: "RealVideo 3" },
  rv40: { label: "RealVideo 4" },
  flv1: { label: "Sorenson H.263（FLV）" },
  dvvideo: { label: "DV" },
  prores: { label: "Apple ProRes" },
  dnxhd: { label: "Avid DNxHD" },
  mjpeg: { label: "Motion JPEG" },
};

export interface CodecVerdict {
  unplayable: boolean;
  /** Readable codec name, empty when the codec is fine or unrecognised. */
  label: string;
}

export function checkVideoCodec(codec: string | undefined): CodecVerdict {
  const key = (codec || "").trim().toLowerCase();
  const note = UNPLAYABLE_CODECS[key];
  return note ? { unplayable: true, label: note.label } : { unplayable: false, label: "" };
}

/** Joins the media root and a library-relative path using the root's own separator. */
export function absoluteMediaPath(root: string, relPath: string): string {
  if (!root) return relPath;
  const windows = root.includes("\\");
  const tail = windows ? relPath.replace(/\//g, "\\") : relPath;
  return `${root.replace(/[\\/]+$/, "")}${windows ? "\\" : "/"}${tail}`;
}

/** Copy-pasteable ffmpeg line: H.264 + AAC in an mp4 the browser can play. */
export function transcodeCommand(filePath: string): string {
  const quoted = `"${filePath.replace(/"/g, '\\"')}"`;
  const stem = filePath.replace(/\.[^./\\]+$/, "").replace(/"/g, '\\"');
  return `ffmpeg -i ${quoted} -c:v libx264 -crf 20 -c:a aac "${stem}.h264.mp4"`;
}
