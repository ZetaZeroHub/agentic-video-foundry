#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

function usage() {
  console.log(`Usage:
  node inspect-existing-video.mjs --video /abs/source.mp4 --out /abs/source-analysis [options]

Options:
  --ffmpeg PATH       FFmpeg executable (default: ffmpeg)
  --ffprobe PATH      ffprobe executable (default: ffprobe)
  --sample-every SEC  Representative-frame interval (default: 15)
  --help              Show this help`);
}

function parseArgs(argv) {
  const result = { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', sampleEvery: 15 };
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (key === '--help') result.help = true;
    else if (key === '--video') result.video = argv[++index];
    else if (key === '--out') result.out = argv[++index];
    else if (key === '--ffmpeg') result.ffmpeg = argv[++index];
    else if (key === '--ffprobe') result.ffprobe = argv[++index];
    else if (key === '--sample-every') result.sampleEvery = Number(argv[++index]);
    else throw new Error(`Unknown argument: ${key}`);
  }
  return result;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim();
    throw new Error(`${command} exited ${result.status}${detail ? `: ${detail}` : ''}`);
  }
  return result;
}

function hashFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function parseAudioSummary(stderr) {
  const summaryAt = stderr.lastIndexOf('Summary:');
  if (summaryAt < 0) return { measured: false };
  const summary = stderr.slice(summaryAt);
  const integrated = summary.match(/Integrated loudness:[\s\S]*?I:\s*(-?[\d.]+) LUFS/);
  const range = summary.match(/Loudness range:[\s\S]*?LRA:\s*([\d.]+) LU/);
  const peak = summary.match(/True peak:[\s\S]*?Peak:\s*(-?[\d.]+) dBFS/);
  return {
    measured: Boolean(integrated || range || peak),
    integratedLufs: integrated ? Number(integrated[1]) : null,
    loudnessRangeLu: range ? Number(range[1]) : null,
    truePeakDbfs: peak ? Number(peak[1]) : null,
  };
}

function representativeTimes(duration, interval) {
  const times = new Set([Math.min(0.5, duration / 2)]);
  for (let time = interval; time < duration - 0.5; time += interval) {
    times.add(Number(time.toFixed(3)));
  }
  if (duration > 1) times.add(Number((duration - 0.5).toFixed(3)));
  return [...times].filter((time) => time >= 0 && time < duration).sort((a, b) => a - b);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    usage();
    return;
  }
  if (!args.video || !args.out) throw new Error('--video and --out are required');
  if (!path.isAbsolute(args.video) || !path.isAbsolute(args.out)) {
    throw new Error('--video and --out must be absolute paths');
  }
  if (!Number.isFinite(args.sampleEvery) || args.sampleEvery <= 0) {
    throw new Error('--sample-every must be a positive number');
  }
  if (!existsSync(args.video)) throw new Error(`Source video not found: ${args.video}`);

  const out = path.resolve(args.out);
  const framesDir = path.join(out, 'representative-frames');
  mkdirSync(framesDir, { recursive: true });

  const probe = run(args.ffprobe, [
    '-v', 'error', '-show_format', '-show_streams', '-print_format', 'json', args.video,
  ]);
  const media = JSON.parse(probe.stdout);
  const duration = Number(media.format?.duration);
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('ffprobe returned no positive duration');

  const sha256 = await hashFile(args.video);
  const frameEntries = [];
  for (const time of representativeTimes(duration, args.sampleEvery)) {
    const milliseconds = String(Math.round(time * 1000)).padStart(9, '0');
    const filename = `frame-${milliseconds}ms.jpg`;
    const outputPath = path.join(framesDir, filename);
    run(args.ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-y', '-ss', String(time), '-i', args.video,
      '-frames:v', '1', '-q:v', '2', outputPath,
    ]);
    frameEntries.push({ time, path: path.relative(out, outputPath) });
  }

  const audioRun = run(args.ffmpeg, [
    '-hide_banner', '-nostats', '-i', args.video, '-map', '0:a:0',
    '-af', 'ebur128=peak=true', '-f', 'null', '-',
  ]);
  const manifest = {
    schemaVersion: 1,
    source: {
      path: path.resolve(args.video),
      sha256,
      sourceReadOnly: true,
    },
    inspection: {
      createdAt: new Date().toISOString(),
      ffmpeg: args.ffmpeg,
      ffprobe: args.ffprobe,
      sampleEverySec: args.sampleEvery,
      transcriptionPerformed: false,
      modelDownloaded: false,
    },
    media,
    audio: parseAudioSummary(audioRun.stderr),
    representativeFrames: frameEntries,
  };
  const manifestPath = path.join(out, 'inspection-manifest.json');
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(`inspection=${manifestPath}`);
  console.log(`frames=${frameEntries.length} duration=${duration.toFixed(3)} sha256=${sha256}`);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
