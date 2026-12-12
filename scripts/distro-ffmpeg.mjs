// read_ext uses two standalone executables, not a Pi package or a Node binding.
// Digests: github.com/shaka-project/static-ffmpeg-binaries/releases/tag/n8.1.2-2
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, copyFileSync, mkdirSync, openSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readMachOCpuTypes, requiredMachOCpuType } from "./desktop-platform.mjs";

const release = "n8.1.2-2";
const base = `https://github.com/shaka-project/static-ffmpeg-binaries/releases/download/${release}`;
const targets = new Map([
  ["aarch64-apple-darwin", {
    suffix: "osx-arm64",
    ffmpeg: "bae78d9849a6e99eadcc83872f4de68adbd149d0847290bbada612d25c12f15e",
    ffprobe: "e510a6099182ab55ab062f7e29d3662e587a954a39d0bbae0c6aa3ad110b5478",
  }],
  ["x86_64-apple-darwin", {
    suffix: "osx-x64",
    ffmpeg: "241c8d5718ceb8b6741887cc13b70cf2b07bf5393356407c83fafe798d0b0930",
    ffprobe: "c5a93f563e7b3e27b73af99aaa1b06db4140c6ed2ae0e1baa2819f648b0dc87e",
  }],
  ["x86_64-pc-windows-msvc", {
    suffix: "win-x64.exe",
    ffmpeg: "e86f2793c73ae6ab4256428a7b5a75a3d323fcd743a7272a948e77f916a87da0",
    ffprobe: "ec5099f30ff7b151ef6db4b2d4e7fcc97660c8b82a184567daa4c8eb6ed2eb5a",
  }],
  ["x86_64-unknown-linux-gnu", {
    suffix: "linux-x64",
    ffmpeg: "9eac5b2b5076db5ff853a6fa0dcd6b8de7d0cac8481eadda6c47cd935825f1ee",
    ffprobe: "065d3c56926052a76e884c4e4b51b7d95248da9391ab7effdcca6b94ceab98cf",
  }],
]);

export function mediaArtifacts(triple) {
  const target = targets.get(triple);
  if (!target) throw new Error(`Unsupported FFmpeg target: ${triple}`);
  const ext = target.suffix.endsWith(".exe") ? ".exe" : "";
  return ["ffmpeg", "ffprobe"].map((tool) => ({
    name: tool + ext, url: `${base}/${tool}-${target.suffix}`, sha256: target[tool],
  }));
}

// mbedTLS embeds PEM marker literals. Never waive the payload check by name alone.
export function isPinnedMediaBinary(path, bytes) {
  const hash = createHash("sha256").update(bytes).digest("hex");
  return [...targets.keys()].some((triple) => mediaArtifacts(triple).some(({ name, sha256 }) =>
    path.endsWith(`/${name}`) && hash === sha256));
}

// Exercise the plugin's actual transport (a seekable file inherited on stdin,
// NOT a pipe), including the default libopus encoder, on each release runner.
export function verifyMediaTools(ffmpeg, ffprobe, dir) {
  const opts = { timeout: 30_000, windowsHide: true };
  const ogg = execFileSync(ffmpeg, ["-v", "error", "-f", "s16le", "-ar", "16000", "-ac", "1", "-i", "pipe:0",
    "-c:a", "libopus", "-b:a", "48k", "-f", "ogg", "pipe:1"], { ...opts, input: Buffer.alloc(32000) });
  const sample = join(dir, "probe.ogg");
  writeFileSync(sample, ogg);
  try {
    for (const tool of [ffprobe, ffmpeg]) {
      const fd = openSync(sample, "r");
      try {
        const output = tool === ffprobe ? ["-show_entries", "stream=codec_name"] : ["-f", "s16le", "pipe:1"];
        const data = execFileSync(tool, ["-v", "error", "-protocol_whitelist", "fd", "-i", "fd:", ...output],
          { ...opts, stdio: [fd, "pipe", "pipe"] });
        if (tool === ffprobe ? !data.includes("codec_name=opus") : !data.length) throw new Error(`Failed fd: smoke test: ${tool}`);
      } finally {
        closeSync(fd);
      }
    }
  } finally {
    rmSync(sample, { force: true });
  }
}

export async function stageMediaTools(dir, triple, fetchImpl = fetch) {
  const artifacts = mediaArtifacts(triple);
  mkdirSync(dir, { recursive: true });
  for (const { name, url, sha256 } of artifacts) {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(180_000) });
    if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (createHash("sha256").update(bytes).digest("hex") !== sha256) throw new Error(`SHA-256 mismatch: ${url}`);
    const path = join(dir, name);
    writeFileSync(path, bytes, { flag: "wx" });
    chmodSync(path, 0o755);
    if (triple.endsWith("-apple-darwin") && !readMachOCpuTypes(path)?.includes(requiredMachOCpuType(triple))) {
      throw new Error(`${name} architecture does not match ${triple}`);
    }
  }
  verifyMediaTools(join(dir, artifacts[0].name), join(dir, artifacts[1].name), dir);
  for (const name of ["COPYING.GPLv3", "SOURCES.txt"]) {
    copyFileSync(new URL(`../distro/ffmpeg/${name}`, import.meta.url), join(dir, name));
  }
  console.log(`pi-seed: FFmpeg + FFprobe ${release} (${triple}), verified hashes, fd: and Opus`);
  return { release, triple };
}
