#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const imageExtensions = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function usage() {
  return `Usage:
  node scripts/batch-draw.mjs <image-folder> [output-folder] [options]
  node scripts/batch-draw.mjs <video-file> [output.mp4] [options]

For an image folder, process PNG, JPG, JPEG, and WebP files in natural filename
order through Draw and save numbered PNGs. For a constant-frame-rate video,
extract every frame, process them through Draw, then rebuild an MP4 at the
source frame rate. The first audio track is kept when present. Video mode
requires ffmpeg and ffprobe.

Options:
  --start <number>  First output number (default: 93)
  --headless        Run Chromium without showing its window
  -h, --help        Show this help

The image-folder output defaults to <image-folder>/painted. The video output
defaults to <video-name>-painted.mp4 beside the source. Existing outputs are
never overwritten. The default browser window is visible while it works.`;
}

function parseArgs(args) {
  const positional = [];
  let start = 93;
  let headless = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--headless') {
      headless = true;
      continue;
    }

    const [option, inlineValue] = arg.split('=', 2);
    if (option === '--start') {
      const value = inlineValue ?? args[++i];
      if (value === undefined || !/^\d+$/.test(value)) {
        throw new Error('--start must be a non-negative integer');
      }
      start = Number(value);
      if (!Number.isSafeInteger(start)) throw new Error('--start is too large');
      continue;
    }

    if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}`);
    positional.push(arg);
  }

  if (positional.length < 1 || positional.length > 2) {
    throw new Error('Provide an image folder or video file and, optionally, an output path');
  }
  return {
    inputPath: path.resolve(positional[0]),
    outputPath: positional[1] ? path.resolve(positional[1]) : null,
    start,
    headless,
  };
}

function runCommand(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-12_000); });
    child.once('error', error => reject(new Error(`Could not run ${command}: ${error.message}`)));
    child.once('close', code => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${command} failed${stderr.trim() ? `: ${stderr.trim()}` : ` (exit ${code})`}`));
    });
  });
}

function parseFrameRate(value) {
  const [numerator, denominator] = value.split('/').map(Number);
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || numerator <= 0 || denominator <= 0) {
    throw new Error(`Invalid video frame rate: ${value}`);
  }
  return numerator / denominator;
}

async function probeVideo(videoPath) {
  const { stdout: infoJson } = await runCommand('ffprobe', [
    '-v', 'error', '-show_streams', '-show_format', '-of', 'json', videoPath,
  ]);
  const info = JSON.parse(infoJson);
  const video = info.streams?.find(stream => stream.codec_type === 'video');
  if (!video) throw new Error('The input file does not contain a video stream');

  const frameRate = video.avg_frame_rate && video.avg_frame_rate !== '0/0'
    ? video.avg_frame_rate
    : video.r_frame_rate;
  const fps = parseFrameRate(frameRate);
  const { stdout: frameJson } = await runCommand('ffprobe', [
    '-v', 'error',
    '-select_streams', 'v:0',
    '-show_frames',
    '-show_entries', 'frame=best_effort_timestamp_time',
    '-of', 'json',
    videoPath,
  ]);
  const frames = JSON.parse(frameJson).frames ?? [];
  if (frames.length === 0) throw new Error('The input video contains no decodable frames');

  const timestamps = frames.map(frame => Number(frame.best_effort_timestamp_time));
  if (timestamps.some(timestamp => !Number.isFinite(timestamp))) {
    throw new Error('Could not read all video frame timestamps');
  }
  const expectedInterval = 1 / fps;
  const tolerance = Math.max(0.0001, expectedInterval * 0.01);
  for (let index = 1; index < timestamps.length; index++) {
    const interval = timestamps[index] - timestamps[index - 1];
    if (interval <= 0 || Math.abs(interval - expectedInterval) > tolerance) {
      throw new Error('Variable-frame-rate video is not supported yet; convert it to constant frame rate first');
    }
  }

  return {
    frameCount: frames.length,
    frameRate,
    fps,
    hasAudio: info.streams.some(stream => stream.codec_type === 'audio'),
  };
}

async function extractVideoFrames(videoPath, outputDir, start, expectedCount) {
  const pattern = path.join(outputDir, 'source_%05d.png');
  await runCommand('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-i', videoPath,
    '-map', '0:v:0',
    '-fps_mode', 'passthrough',
    '-start_number', String(start),
    '-f', 'image2',
    pattern,
  ]);
  const images = (await readdir(outputDir, { withFileTypes: true }))
    .filter(entry => entry.isFile() && path.extname(entry.name).toLowerCase() === '.png')
    .map(entry => path.join(outputDir, entry.name))
    .sort((a, b) => path.basename(a).localeCompare(path.basename(b), undefined, {
      numeric: true,
      sensitivity: 'base',
    }));
  if (images.length !== expectedCount) {
    throw new Error(`Extracted ${images.length} frames; expected ${expectedCount}`);
  }
  return images;
}

async function assembleVideo(videoPath, outputPath, frameDir, start, info) {
  const args = [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-framerate', info.frameRate,
    '-start_number', String(start),
    '-i', path.join(frameDir, 'frames_%05d.png'),
    '-i', videoPath,
    '-map', '0:v:0',
    '-map', '1:a:0?',
    '-frames:v', String(info.frameCount),
    '-t', (info.frameCount / info.fps).toFixed(6),
    '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2',
    '-c:v', 'libx264',
    '-preset', 'medium',
    '-crf', '18',
    '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart',
  ];
  if (info.hasAudio) args.push('-c:a', 'aac', '-b:a', '192k');
  args.push(outputPath);
  await runCommand('ffmpeg', args);

  const outputInfo = await probeVideo(outputPath);
  if (outputInfo.frameCount !== info.frameCount
    || Math.abs(outputInfo.fps - info.fps) > 0.001
    || outputInfo.hasAudio !== info.hasAudio) {
    throw new Error(`The assembled video did not preserve the source frame count, rate, or audio: ${outputPath}`);
  }
}

async function findFreePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function startLocalServer() {
  const port = await findFreePort();
  const child = spawn('python3', [
    '-m', 'http.server', String(port), '--bind', '127.0.0.1',
  ], {
    cwd: projectRoot,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let serverError = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { serverError += chunk; });
  let spawnError;
  child.on('error', error => { spawnError = error; });

  const url = `http://127.0.0.1:${port}/draw.html`;
  for (let attempt = 0; attempt < 100; attempt++) {
    if (spawnError) throw new Error(`Could not start the local server: ${spawnError.message}`);
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`The local server exited early. ${serverError.trim()}`);
    }
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (response.ok) return { child, url };
    } catch {
      // The server may not have bound its port yet.
    }
    await delay(100);
  }
  await stopLocalServer(child);
  throw new Error(`The local server did not become ready. ${serverError.trim()}`);
}

async function stopLocalServer(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  await Promise.race([exited, delay(2000)]);
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
}

async function waitForPageFunction(page, predicate, argument, options) {
  let rejectOnPageError;
  const pageError = new Promise((_, reject) => {
    rejectOnPageError = error => reject(new Error(`Draw page error: ${error.message}`));
    page.once('pageerror', rejectOnPageError);
  });
  try {
    return await Promise.race([
      page.waitForFunction(predicate, argument, options),
      pageError,
    ]);
  } finally {
    page.off('pageerror', rejectOnPageError);
  }
}

async function listImages(inputDir) {
  const entries = await readdir(inputDir, { withFileTypes: true });
  return entries
    .filter(entry => entry.isFile() && imageExtensions.has(path.extname(entry.name).toLowerCase()))
    .map(entry => path.join(inputDir, entry.name))
    .sort((a, b) => path.basename(a).localeCompare(path.basename(b), undefined, {
      numeric: true,
      sensitivity: 'base',
    }));
}

async function assertDoesNotExist(target) {
  try {
    await access(target);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  throw new Error(`Output already exists; refusing to overwrite: ${target}`);
}

async function processImageBatch(images, outputDir, start, page) {
  if (images.length === 0) throw new Error('No PNG, JPG, JPEG, or WebP images found');
  await mkdir(outputDir, { recursive: true });
  const existing = new Set(await readdir(outputDir));
  const targets = images.map((_, index) =>
    path.join(outputDir, `frames_${String(start + index).padStart(5, '0')}.png`));
  const collisions = targets.filter(target => existing.has(path.basename(target)));
  if (collisions.length) {
    throw new Error(`Output already exists; refusing to overwrite: ${collisions.slice(0, 3).join(', ')}`);
  }

  for (let index = 0; index < images.length; index++) {
    const source = images[index];
    const output = targets[index];
    console.log(`[${index + 1}/${images.length}] ${path.basename(source)} → ${path.basename(output)}`);

    const historyStart = await page.evaluate(() => window.__batchDrawStatuses.length);
    await page.locator('#fileInput').setInputFiles(source);
    await waitForPageFunction(page, startIndex => {
      const history = window.__batchDrawStatuses.slice(startIndex);
      const status = document.querySelector('#drawStatus').textContent.trim();
      const analysisStarted = history.some(value => value.startsWith('ANALYZING'));
      const terminal = status === 'READY TO DRAW'
        || status.startsWith('NOTHING TO PAINT')
        || status.startsWith('NO SUBJECT PIXELS')
        || status === 'ANALYSIS FAILED'
        || status === 'IMAGE LOAD FAILED';
      return (analysisStarted && terminal) || history.includes('IMAGE LOAD FAILED');
    }, historyStart, { timeout: 600_000 });

    const status = (await page.locator('#drawStatus').innerText()).trim();
    if (status !== 'READY TO DRAW') {
      const detail = (await page.locator('#analysisStat').innerText()).trim();
      throw new Error(`${path.basename(source)} could not be prepared: ${status}${detail ? ` (${detail})` : ''}`);
    }

    await page.locator('#startBtn').click();
    await waitForPageFunction(page, () =>
      document.querySelector('#drawStatus').textContent.trim() === '✓ DRAWING COMPLETE',
    null, { timeout: 0 });

    const downloadPromise = page.waitForEvent('download', { timeout: 120_000 });
    await page.locator('#exportDrawing').click();
    const download = await downloadPromise;
    await download.saveAs(output);

    const fileStat = await stat(output);
    const signature = await readFile(output, { encoding: null, flag: 'r' });
    if (fileStat.size <= pngSignature.length || !signature.subarray(0, 8).equals(pngSignature)) {
      throw new Error(`Export did not produce a valid PNG: ${output}`);
    }
    console.log(`  saved ${path.basename(output)} (${fileStat.size.toLocaleString()} bytes)`);
  }
}

async function withDrawPage(headless, callback) {
  let server;
  let browser;
  try {
    server = await startLocalServer();
    browser = await chromium.launch({ headless });
    const context = await browser.newContext({ acceptDownloads: true });
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    await page.goto(server.url, { waitUntil: 'domcontentloaded' });

    await page.evaluate(() => {
      const status = document.querySelector('#drawStatus');
      window.__batchDrawStatuses = [status.textContent.trim()];
      new MutationObserver(() => {
        window.__batchDrawStatuses.push(status.textContent.trim());
      }).observe(status, { childList: true, characterData: true, subtree: true });
    });
    await callback(page);
  } finally {
    try {
      await browser?.close();
    } finally {
      await stopLocalServer(server?.child);
    }
  }
}

async function runVideoBatch(inputPath, outputPath, start, headless) {
  const info = await probeVideo(inputPath);
  if (path.extname(outputPath).toLowerCase() !== '.mp4') {
    throw new Error('Video output path must use the .mp4 extension');
  }
  await assertDoesNotExist(outputPath);
  await mkdir(path.dirname(outputPath), { recursive: true });
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'morphogen-video-batch-'));
  const extractedDir = path.join(tempDir, 'source');
  const paintedDir = path.join(tempDir, 'painted');

  try {
    await mkdir(extractedDir);
    await mkdir(paintedDir);
    console.log(`Extracting ${info.frameCount} frames at ${info.frameRate} fps`);
    const images = await extractVideoFrames(inputPath, extractedDir, start, info.frameCount);
    await withDrawPage(headless, page => processImageBatch(images, paintedDir, start, page));
    await assembleVideo(inputPath, outputPath, paintedDir, start, info);
    console.log(`Created ${outputPath} (${info.frameCount} frames${info.hasAudio ? ', source audio included' : ''})`);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(usage());
    return;
  }

  const inputInfo = await stat(options.inputPath);
  if (inputInfo.isDirectory()) {
    const outputDir = options.outputPath ?? path.join(options.inputPath, 'painted');
    const images = await listImages(options.inputPath);
    if (images.length === 0) throw new Error('No PNG, JPG, JPEG, or WebP images found in the input folder');
    await withDrawPage(options.headless, async page => {
      await processImageBatch(images, outputDir, options.start, page);
      console.log(`Finished ${images.length} images in ${outputDir}`);
    });
    return;
  }

  if (!inputInfo.isFile()) throw new Error('Input must be an image folder or a video file');
  const outputPath = options.outputPath ?? path.join(
    path.dirname(options.inputPath),
    `${path.parse(options.inputPath).name}-painted.mp4`,
  );
  await runVideoBatch(options.inputPath, outputPath, options.start, options.headless);
}

main().catch(error => {
  console.error(`Batch draw failed: ${error.message}`);
  process.exitCode = 1;
});
