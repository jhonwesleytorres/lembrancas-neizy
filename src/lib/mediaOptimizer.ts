export interface ProcessedMediaResult {
  fullBlob: Blob;
  thumbBlob: Blob;
  type: 'image' | 'video';
  format: string;
  width: number;
  height: number;
  originalSize: number;
  optimizedSize: number;
}

function base64ToBlob(base64: string, mimeType: string): Blob {
  const byteCharacters = atob(base64);
  const byteArrays: Uint8Array[] = [];

  for (let offset = 0; offset < byteCharacters.length; offset += 1024) {
    const slice = byteCharacters.slice(offset, offset + 1024);
    const byteNumbers = new Array(slice.length);
    for (let i = 0; i < slice.length; i++) {
      byteNumbers[i] = slice.charCodeAt(i);
    }
    byteArrays.push(new Uint8Array(byteNumbers));
  }

  return new Blob(byteArrays as BlobPart[], { type: mimeType });
}

/**
 * Processa fotos via API Route (/api/process-media com Sharp)
 * e possui fallback em Canvas WebP caso o arquivo exceda limites de rede.
 */
async function processImageFile(
  file: File,
  onProgress?: (pct: number) => void
): Promise<ProcessedMediaResult> {
  onProgress?.(10);

  try {
    const formData = new FormData();
    formData.append('file', file);
    formData.append('format', 'webp');

    onProgress?.(35);
    const response = await fetch('/api/process-media', {
      method: 'POST',
      body: formData,
    });

    if (!response.ok) {
      throw new Error('Fallback para otimização local WebP');
    }

    const data = await response.json();
    onProgress?.(90);

    const fullBlob = base64ToBlob(data.fullBase64, data.mimeType);
    const thumbBlob = base64ToBlob(data.thumbBase64, 'image/webp');

    onProgress?.(100);
    return {
      fullBlob,
      thumbBlob,
      type: 'image',
      format: data.extension,
      width: data.width,
      height: data.height,
      originalSize: data.originalSize,
      optimizedSize: data.optimizedSize,
    };
  } catch {
    // Fallback Client-Side Canvas -> WebP caso offline
    return processImageClientFallback(file, onProgress);
  }
}

async function processImageClientFallback(
  file: File,
  onProgress?: (pct: number) => void
): Promise<ProcessedMediaResult> {
  const bitmap = await createImageBitmap(file);
  const srcW = bitmap.width;
  const srcH = bitmap.height;

  // 1. Gera versão Thumbnail 320x320 em WebP leve (~6 a 12 KB) para a Grade
  const thumbSize = 320;
  const thumbCanvas = document.createElement('canvas');
  thumbCanvas.width = thumbSize;
  thumbCanvas.height = thumbSize;
  const thumbCtx = thumbCanvas.getContext('2d')!;
  const minSide = Math.min(srcW, srcH);
  const sx = (srcW - minSide) / 2;
  const sy = (srcH - minSide) / 2;
  thumbCtx.drawImage(bitmap, sx, sy, minSide, minSide, 0, 0, thumbSize, thumbSize);

  const thumbBlob = await new Promise<Blob>((resolve) =>
    thumbCanvas.toBlob((b) => resolve(b || file), 'image/webp', 0.58)
  );
  onProgress?.(40);

  // 2. Loop de Compressão Adaptativa em WebP para garantir redução real de tamanho (inclusive HEIC)
  const compressionSteps = [
    { maxDim: 1600, quality: 0.72 },
    { maxDim: 1440, quality: 0.62 },
    { maxDim: 1280, quality: 0.52 },
    { maxDim: 1080, quality: 0.44 },
    { maxDim: 960, quality: 0.36 },
    { maxDim: 800, quality: 0.28 },
    { maxDim: 640, quality: 0.22 },
  ];

  const targetMaxTotalBytes = Math.max(10 * 1024, Math.floor(file.size * 0.72));
  let fullBlob: Blob = file;
  let finalWidth = srcW;
  let finalHeight = srcH;

  for (let s = 0; s < compressionSteps.length; s++) {
    const { maxDim, quality } = compressionSteps[s];
    let width = srcW;
    let height = srcH;

    if (width > maxDim || height > maxDim) {
      const ratio = Math.min(maxDim / width, maxDim / height);
      width = Math.max(1, Math.round(width * ratio));
      height = Math.max(1, Math.round(height * ratio));
    }

    const fullCanvas = document.createElement('canvas');
    fullCanvas.width = width;
    fullCanvas.height = height;
    const fullCtx = fullCanvas.getContext('2d')!;
    fullCtx.drawImage(bitmap, 0, 0, width, height);

    const candidate = await new Promise<Blob | null>((resolve) =>
      fullCanvas.toBlob((b) => resolve(b), 'image/webp', quality)
    );
    if (!candidate) continue;

    fullBlob = candidate;
    finalWidth = width;
    finalHeight = height;

    if (fullBlob.size + thumbBlob.size + 512 <= targetMaxTotalBytes) {
      break;
    }
  }

  onProgress?.(100);

  return {
    fullBlob,
    thumbBlob,
    type: 'image',
    format: 'webp',
    width: finalWidth,
    height: finalHeight,
    originalSize: file.size,
    optimizedSize: fullBlob.size,
  };
}

function withMediaTimeout<T>(promise: Promise<T>, ms: number, label = 'timeout'): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(label)), ms);
    Promise.resolve(promise).then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

async function createFallbackVideoThumb(): Promise<Blob> {
  const c = document.createElement('canvas');
  c.width = 320;
  c.height = 320;
  const ctx = c.getContext('2d')!;
  const grad = ctx.createLinearGradient(0, 0, 320, 320);
  grad.addColorStop(0, '#18181b');
  grad.addColorStop(1, '#27272a');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 320, 320);
  ctx.fillStyle = 'rgba(251, 191, 36, 0.22)';
  ctx.beginPath();
  ctx.arc(160, 160, 52, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#fbbf24';
  ctx.beginPath();
  ctx.moveTo(146, 134);
  ctx.lineTo(146, 186);
  ctx.lineTo(190, 160);
  ctx.closePath();
  ctx.fill();
  const blob = await new Promise<Blob | null>((r) => c.toBlob((b) => r(b), 'image/webp', 0.65));
  return blob || new Blob([], { type: 'image/webp' });
}

export function getBestSupportedVideoMime(mp4Only = false): string {
  if (typeof MediaRecorder === 'undefined') return '';
  const mp4Candidates = [
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    'video/mp4;codecs=avc1.4D401E,mp4a.40.2',
    'video/mp4;codecs=avc1,mp4a.40.2',
    'video/mp4',
  ];
  const webmCandidates = [
    'video/webm;codecs=vp8,opus',
    'video/webm;codecs=vp9,opus',
    'video/webm',
  ];
  const list = mp4Only ? mp4Candidates : [...mp4Candidates, ...webmCandidates];
  return (
    list.find((m) => {
      try {
        return MediaRecorder.isTypeSupported(m);
      } catch {
        return false;
      }
    }) || ''
  );
}

/**
 * Processa e comprime vídeos do celular com proteção contra travamentos:
 * - Timeouts em carregamento, seek, AudioContext.resume, video.play e recorder.stop
 * - Detector de travamento (stall detector) e suporte a cancelamento (abortSignal)
 * - Prioriza MP4 para compatibilidade com iPhone/Android/WhatsApp
 */
async function processVideoFile(
  file: File,
  onProgress?: (pct: number) => void,
  abortSignal?: AbortSignal
): Promise<ProcessedMediaResult> {
  onProgress?.(6);
  const videoUrl = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.src = videoUrl;
  video.muted = true;
  video.defaultMuted = true;
  video.playsInline = true;
  video.setAttribute('playsinline', '');
  video.setAttribute('webkit-playsinline', '');
  video.preload = 'auto';
  video.style.cssText =
    'position:fixed;top:-9999px;left:-9999px;width:1px;height:1px;opacity:0.01;pointer-events:none;';
  document.body.appendChild(video);

  const originalExtIsWebm =
    (file.type || '').includes('webm') || /\.webm$/i.test(file.name || '');
  let thumbBlob: Blob | null = null;
  let optimizedVideoBlob: Blob | null = null;
  let format = originalExtIsWebm ? 'webm' : 'mp4';
  let targetW = 1080;
  let targetH = 1920;

  try {
    let loaded = false;
    try {
      await withMediaTimeout(
        new Promise<void>((resolve, reject) => {
          if (video.readyState >= 2) {
            resolve();
            return;
          }
          const cleanup = () => {
            video.removeEventListener('loadeddata', onReady);
            video.removeEventListener('canplay', onReady);
            video.removeEventListener('error', onErr);
          };
          const onReady = () => {
            cleanup();
            resolve();
          };
          const onErr = () => {
            cleanup();
            reject(new Error('decode_error'));
          };
          video.addEventListener('loadeddata', onReady, { once: true });
          video.addEventListener('canplay', onReady, { once: true });
          video.addEventListener('error', onErr, { once: true });
          try {
            video.load();
          } catch {}
        }),
        8000,
        'video_load_timeout'
      );
      loaded = true;
    } catch (loadErr) {
      console.warn('Fallback para vídeo original (erro ao decodificar):', loadErr);
    }

    if (!loaded) {
      thumbBlob = await createFallbackVideoThumb();
      optimizedVideoBlob = new Blob([file], {
        type: originalExtIsWebm ? 'video/webm' : 'video/mp4',
      });
      onProgress?.(100);
      return {
        fullBlob: optimizedVideoBlob,
        thumbBlob,
        type: 'video',
        format,
        width: targetW,
        height: targetH,
        originalSize: file.size,
        optimizedSize: optimizedVideoBlob.size,
      };
    }

    const duration =
      Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 1;
    const vw = video.videoWidth || 1080;
    const vh = video.videoHeight || 1920;
    targetW = vw;
    targetH = vh;

    // 1. Captura frame em 0.5s para gerar Thumbnail WebP leve (320x320)
    onProgress?.(10);
    try {
      const seekTarget = Math.min(0.5, duration / 2);
      if (seekTarget > 0.05) {
        await withMediaTimeout(
          new Promise<void>((resolve) => {
            const onSeek = () => {
              video.removeEventListener('seeked', onSeek);
              resolve();
            };
            video.addEventListener('seeked', onSeek, { once: true });
            try {
              video.currentTime = seekTarget;
            } catch {
              resolve();
            }
          }),
          1500,
          'seek_timeout'
        ).catch(() => {});
      }

      const thumbSize = 320;
      const thumbCanvas = document.createElement('canvas');
      thumbCanvas.width = thumbSize;
      thumbCanvas.height = thumbSize;
      const thumbCtx = thumbCanvas.getContext('2d')!;
      const minSide = Math.min(vw, vh);
      const sx = (vw - minSide) / 2;
      const sy = (vh - minSide) / 2;
      thumbCtx.drawImage(video, sx, sy, minSide, minSide, 0, 0, thumbSize, thumbSize);
      thumbBlob = await new Promise<Blob | null>((resolve) =>
        thumbCanvas.toBlob((b) => resolve(b), 'image/webp', 0.58)
      );
    } catch {}

    if (!thumbBlob || thumbBlob.size === 0) {
      thumbBlob = await createFallbackVideoThumb();
    }

    // 2. Compressão protegida (somente se <= 90s e > 1.5 MB)
    const supportedMime = getBestSupportedVideoMime(false);
    const shouldCompress =
      Boolean(supportedMime) &&
      duration <= 90 &&
      file.size > 1.5 * 1024 * 1024 &&
      !abortSignal?.aborted;

    if (shouldCompress) {
      const targetMaxTotalBytes = Math.max(32 * 1024, Math.floor(file.size * 0.58));
      const maxVideoBudgetBytes = Math.max(
        24 * 1024,
        targetMaxTotalBytes - thumbBlob.size - 512
      );
      const maxAllowedTotalBps = Math.floor(
        (maxVideoBudgetBytes * 8) / Math.max(0.5, duration)
      );

      const audioBps = Math.min(
        64000,
        Math.max(24000, Math.floor(maxAllowedTotalBps * 0.15))
      );
      const videoBps = Math.min(
        1150000,
        Math.max(60000, maxAllowedTotalBps - audioBps)
      );

      const maxDim = videoBps >= 650000 ? 1280 : videoBps >= 320000 ? 854 : 640;
      if (targetW > maxDim || targetH > maxDim) {
        const ratio = Math.min(maxDim / targetW, maxDim / targetH);
        targetW = Math.max(2, Math.round(targetW * ratio) & ~1);
        targetH = Math.max(2, Math.round(targetH * ratio) & ~1);
      }

      let audioCtx: AudioContext | null = null;
      let combinedStream: MediaStream | null = null;
      let drawTimer: ReturnType<typeof setInterval> | null = null;
      let stallTimer: ReturnType<typeof setInterval> | null = null;
      let recorder: MediaRecorder | null = null;
      let abortedOrStalled = false;

      try {
        const workCanvas = document.createElement('canvas');
        workCanvas.width = targetW;
        workCanvas.height = targetH;
        const ctx = workCanvas.getContext('2d')!;

        const canvasStream = workCanvas.captureStream(24);
        const combinedTracks = [...canvasStream.getVideoTracks()];
        let hasAudioTrack = false;

        try {
          const AudioContextClass =
            window.AudioContext ||
            (window as unknown as { webkitAudioContext: typeof AudioContext })
              .webkitAudioContext;
          if (AudioContextClass) {
            audioCtx = new AudioContextClass();
            if (audioCtx.state === 'suspended') {
              await withMediaTimeout(
                audioCtx.resume(),
                400,
                'audio_resume_timeout'
              ).catch(() => {});
            }
            if (audioCtx.state === 'running') {
              const sourceNode = audioCtx.createMediaElementSource(video);
              const destNode = audioCtx.createMediaStreamDestination();
              sourceNode.connect(destNode);
              video.muted = false;
              video.volume = 1.0;
              const aTracks = destNode.stream.getAudioTracks();
              if (aTracks.length > 0) {
                combinedTracks.push(...aTracks);
                hasAudioTrack = true;
              }
            }
          }
        } catch {
          video.muted = true;
        }

        if (!hasAudioTrack) {
          const videoWithCapture = video as HTMLVideoElement & {
            captureStream?: () => MediaStream;
            mozCaptureStream?: () => MediaStream;
          };
          if (
            typeof videoWithCapture.captureStream === 'function' ||
            typeof videoWithCapture.mozCaptureStream === 'function'
          ) {
            try {
              const vStream = videoWithCapture.captureStream
                ? videoWithCapture.captureStream()
                : videoWithCapture.mozCaptureStream!();
              const aTracks = vStream.getAudioTracks();
              if (aTracks.length > 0) {
                combinedTracks.push(...aTracks);
              }
            } catch {}
          }
        }

        combinedStream = new MediaStream(combinedTracks);
        recorder = new MediaRecorder(combinedStream, {
          mimeType: supportedMime,
          videoBitsPerSecond: videoBps,
          audioBitsPerSecond: audioBps,
        });

        const chunks: BlobPart[] = [];
        recorder.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) chunks.push(ev.data);
        };

        const recordingDone = new Promise<void>((resolve, reject) => {
          recorder!.onstop = () => resolve();
          recorder!.onerror = (e) => reject(e);
        });

        await withMediaTimeout(
          new Promise<void>((resolve) => {
            if (video.currentTime <= 0.05) {
              resolve();
              return;
            }
            const onSeek0 = () => {
              video.removeEventListener('seeked', onSeek0);
              resolve();
            };
            video.addEventListener('seeked', onSeek0, { once: true });
            try {
              video.currentTime = 0;
            } catch {
              resolve();
            }
          }),
          1000,
          'seek0_timeout'
        ).catch(() => {});

        ctx.drawImage(video, 0, 0, targetW, targetH);
        recorder.start(250);

        drawTimer = setInterval(() => {
          if (!video.paused && !video.ended) {
            try {
              ctx.drawImage(video, 0, 0, targetW, targetH);
            } catch {}
            const pct = Math.min(
              97,
              Math.max(12, Math.round((video.currentTime / duration) * 85) + 12)
            );
            onProgress?.(pct);
          }
        }, 42);

        try {
          await withMediaTimeout(video.play(), 4000, 'play_timeout');
        } catch (playErr) {
          if (!video.muted) {
            video.muted = true;
            await withMediaTimeout(video.play(), 3000, 'play_muted_timeout');
          } else {
            throw playErr;
          }
        }

        await new Promise<void>((resolve) => {
          let finished = false;
          let lastTime = video.currentTime;
          let lastAdvanceAt = Date.now();
          const startedAt = Date.now();
          const maxTotalMs = duration * 1000 + 6000;

          const finish = (didAbort = false) => {
            if (finished) return;
            finished = true;
            if (didAbort) abortedOrStalled = true;
            video.removeEventListener('ended', onEnded);
            video.removeEventListener('error', onErr);
            if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
            if (stallTimer) clearInterval(stallTimer);
            resolve();
          };

          const onEnded = () => finish(false);
          const onErr = () => finish(true);
          const onAbort = () => finish(true);

          video.addEventListener('ended', onEnded, { once: true });
          video.addEventListener('error', onErr, { once: true });
          if (abortSignal) {
            if (abortSignal.aborted) {
              finish(true);
              return;
            }
            abortSignal.addEventListener('abort', onAbort, { once: true });
          }

          stallTimer = setInterval(() => {
            const now = Date.now();
            if (video.currentTime > lastTime + 0.05) {
              lastTime = video.currentTime;
              lastAdvanceAt = now;
            } else if (now - lastAdvanceAt > 4000 || now - startedAt > maxTotalMs) {
              finish(true);
            }
          }, 500);
        });

        if (drawTimer) clearInterval(drawTimer);
        if (stallTimer) clearInterval(stallTimer);
        try {
          video.pause();
        } catch {}

        if (recorder.state !== 'inactive') {
          try {
            recorder.stop();
          } catch {}
          await withMediaTimeout(recordingDone, 3000, 'recorder_stop_timeout').catch(
            () => {}
          );
        }

        if (!abortedOrStalled) {
          const outType = supportedMime.includes('mp4') ? 'video/mp4' : 'video/webm';
          const compressedCandidate = new Blob(chunks, { type: outType });

          if (
            compressedCandidate.size > 0 &&
            compressedCandidate.size + thumbBlob.size + 512 < file.size
          ) {
            optimizedVideoBlob = compressedCandidate;
            format = outType === 'video/mp4' ? 'mp4' : 'webm';
          }
        }
      } catch (err) {
        console.warn('Fallback de compressão de vídeo:', err);
      } finally {
        if (drawTimer) clearInterval(drawTimer);
        if (stallTimer) clearInterval(stallTimer);
        try {
          video.pause();
        } catch {}
        if (recorder && recorder.state !== 'inactive') {
          try {
            recorder.stop();
          } catch {}
        }
        combinedStream?.getTracks().forEach((t) => t.stop());
        if (audioCtx) audioCtx.close().catch(() => {});
      }
    }
  } finally {
    try {
      video.pause();
      video.removeAttribute('src');
      video.load();
    } catch {}
    if (video.parentNode) video.parentNode.removeChild(video);
    URL.revokeObjectURL(videoUrl);
  }

  if (!thumbBlob) {
    thumbBlob = await createFallbackVideoThumb();
  }

  if (!optimizedVideoBlob) {
    format = originalExtIsWebm ? 'webm' : 'mp4';
    optimizedVideoBlob = new Blob([file], {
      type: originalExtIsWebm ? 'video/webm' : 'video/mp4',
    });
  }

  onProgress?.(100);

  return {
    fullBlob: optimizedVideoBlob,
    thumbBlob,
    type: 'video',
    format,
    width: targetW,
    height: targetH,
    originalSize: file.size,
    optimizedSize: optimizedVideoBlob.size,
  };
}

export async function processAndOptimizeMedia(
  file: File,
  onProgress?: (pct: number) => void,
  abortSignal?: AbortSignal
): Promise<ProcessedMediaResult> {
  const fname = (file.name || '').toLowerCase();
  if (file.type.startsWith('video/') || /\.(mp4|mov|webm|m4v|avi|mkv)$/i.test(fname)) {
    return processVideoFile(file, onProgress, abortSignal);
  }
  return processImageFile(file, onProgress);
}

export interface MobileExportResult {
  blob: Blob;
  filename: string;
  mimeType: string;
  ext: string;
}

async function convertImageBlobToJpeg(sourceBlob: Blob): Promise<Blob> {
  let drawable: ImageBitmap | HTMLImageElement | null = null;
  let width = 0;
  let height = 0;

  try {
    if (typeof createImageBitmap === 'function') {
      drawable = await createImageBitmap(sourceBlob);
      width = drawable.width;
      height = drawable.height;
    }
  } catch {
    drawable = null;
  }

  if (!drawable) {
    const objUrl = URL.createObjectURL(sourceBlob);
    try {
      drawable = await withMediaTimeout(
        new Promise<HTMLImageElement>((res, rej) => {
          const img = new Image();
          img.onload = () => res(img);
          img.onerror = () => rej(new Error('Falha ao decodificar imagem'));
          img.src = objUrl;
        }),
        8000,
        'image_decode_timeout'
      );
      width = drawable.naturalWidth || drawable.width;
      height = drawable.naturalHeight || drawable.height;
    } finally {
      URL.revokeObjectURL(objUrl);
    }
  }

  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, width);
  canvas.height = Math.max(1, height);
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(drawable, 0, 0, canvas.width, canvas.height);
  if ('close' in drawable && typeof drawable.close === 'function') drawable.close();

  const jpegBlob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.92)
  );
  if (!jpegBlob || jpegBlob.size === 0) {
    throw new Error('Falha ao gerar arquivo JPEG');
  }
  return jpegBlob;
}

async function convertVideoBlobToMp4(
  sourceBlob: Blob,
  onProgress?: (pct: number) => void
): Promise<{ blob: Blob; ext: string; mimeType: string }> {
  const mp4Mime = getBestSupportedVideoMime(true);
  if (!mp4Mime) {
    return { blob: sourceBlob, ext: 'webm', mimeType: sourceBlob.type || 'video/webm' };
  }

  const url = URL.createObjectURL(sourceBlob);
  const video = document.createElement('video');
  video.src = url;
  video.muted = true;
  video.defaultMuted = true;
  video.playsInline = true;
  video.setAttribute('playsinline', '');
  video.setAttribute('webkit-playsinline', '');
  video.preload = 'auto';
  video.style.cssText =
    'position:fixed;top:-9999px;left:-9999px;width:1px;height:1px;opacity:0.01;pointer-events:none;';
  document.body.appendChild(video);

  let audioCtx: AudioContext | null = null;
  let combinedStream: MediaStream | null = null;
  let drawTimer: ReturnType<typeof setInterval> | null = null;
  let stallTimer: ReturnType<typeof setInterval> | null = null;
  let recorder: MediaRecorder | null = null;

  try {
    await withMediaTimeout(
      new Promise<void>((res, rej) => {
        if (video.readyState >= 2) {
          res();
          return;
        }
        const cleanup = () => {
          video.removeEventListener('loadeddata', onReady);
          video.removeEventListener('canplay', onReady);
          video.removeEventListener('error', onErr);
        };
        const onReady = () => {
          cleanup();
          res();
        };
        const onErr = () => {
          cleanup();
          rej(new Error('webm_decode_error'));
        };
        video.addEventListener('loadeddata', onReady, { once: true });
        video.addEventListener('canplay', onReady, { once: true });
        video.addEventListener('error', onErr, { once: true });
        try {
          video.load();
        } catch {}
      }),
      8000,
      'webm_load_timeout'
    );

    const duration =
      Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 1;
    const vw = Math.max(2, (video.videoWidth || 720) & ~1);
    const vh = Math.max(2, (video.videoHeight || 1280) & ~1);

    const canvas = document.createElement('canvas');
    canvas.width = vw;
    canvas.height = vh;
    const ctx = canvas.getContext('2d')!;
    const canvasStream = canvas.captureStream(24);
    const combinedTracks = [...canvasStream.getVideoTracks()];

    try {
      const AudioContextClass =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext })
          .webkitAudioContext;
      if (AudioContextClass) {
        audioCtx = new AudioContextClass();
        if (audioCtx.state === 'suspended') {
          await withMediaTimeout(audioCtx.resume(), 400, 'audio_resume_timeout').catch(
            () => {}
          );
        }
        if (audioCtx.state === 'running') {
          const src = audioCtx.createMediaElementSource(video);
          const dst = audioCtx.createMediaStreamDestination();
          src.connect(dst);
          video.muted = false;
          video.volume = 1.0;
          combinedTracks.push(...dst.stream.getAudioTracks());
        }
      }
    } catch {
      video.muted = true;
    }

    combinedStream = new MediaStream(combinedTracks);
    recorder = new MediaRecorder(combinedStream, {
      mimeType: mp4Mime,
      videoBitsPerSecond: 1800000,
      audioBitsPerSecond: 96000,
    });

    const chunks: BlobPart[] = [];
    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) chunks.push(ev.data);
    };

    const recordingDone = new Promise<void>((resolve, reject) => {
      recorder!.onstop = () => resolve();
      recorder!.onerror = (e) => reject(e);
    });

    video.currentTime = 0;
    ctx.drawImage(video, 0, 0, vw, vh);
    recorder.start(250);

    drawTimer = setInterval(() => {
      if (!video.paused && !video.ended) {
        try {
          ctx.drawImage(video, 0, 0, vw, vh);
        } catch {}
        onProgress?.(
          Math.min(98, Math.max(5, Math.round((video.currentTime / duration) * 95)))
        );
      }
    }, 42);

    try {
      await withMediaTimeout(video.play(), 4000, 'play_timeout');
    } catch {
      video.muted = true;
      await withMediaTimeout(video.play(), 3000, 'play_muted_timeout');
    }

    let stalled = false;
    await new Promise<void>((resolve) => {
      let done = false;
      let lastTime = video.currentTime;
      let lastAdvanceAt = Date.now();
      const startedAt = Date.now();
      const maxMs = duration * 1000 + 6000;

      const finish = (didStall = false) => {
        if (done) return;
        done = true;
        stalled = didStall;
        video.removeEventListener('ended', onEnded);
        video.removeEventListener('error', onErr);
        if (stallTimer) clearInterval(stallTimer);
        resolve();
      };
      const onEnded = () => finish(false);
      const onErr = () => finish(true);

      video.addEventListener('ended', onEnded, { once: true });
      video.addEventListener('error', onErr, { once: true });

      stallTimer = setInterval(() => {
        const now = Date.now();
        if (video.currentTime > lastTime + 0.05) {
          lastTime = video.currentTime;
          lastAdvanceAt = now;
        } else if (now - lastAdvanceAt > 4000 || now - startedAt > maxMs) {
          finish(true);
        }
      }, 500);
    });

    if (drawTimer) clearInterval(drawTimer);
    if (stallTimer) clearInterval(stallTimer);
    try {
      video.pause();
    } catch {}

    if (recorder.state !== 'inactive') {
      try {
        recorder.stop();
      } catch {}
      await withMediaTimeout(recordingDone, 3000, 'stop_timeout').catch(() => {});
    }

    if (!stalled && chunks.length > 0) {
      const mp4Blob = new Blob(chunks, { type: 'video/mp4' });
      if (mp4Blob.size > 0) {
        return { blob: mp4Blob, ext: 'mp4', mimeType: 'video/mp4' };
      }
    }
  } catch (err) {
    console.warn('Não foi possível converter WebM para MP4 neste navegador:', err);
  } finally {
    if (drawTimer) clearInterval(drawTimer);
    if (stallTimer) clearInterval(stallTimer);
    try {
      video.pause();
      video.removeAttribute('src');
      video.load();
    } catch {}
    if (recorder && recorder.state !== 'inactive') {
      try {
        recorder.stop();
      } catch {}
    }
    combinedStream?.getTracks().forEach((t) => t.stop());
    if (audioCtx) audioCtx.close().catch(() => {});
    if (video.parentNode) video.parentNode.removeChild(video);
    URL.revokeObjectURL(url);
  }

  return { blob: sourceBlob, ext: 'webm', mimeType: sourceBlob.type || 'video/webm' };
}

/**
 * Converte a mídia para um formato universal de celular (Foto -> JPG, Vídeo -> MP4)
 * antes de baixar ou compartilhar.
 */
export async function prepareMediaForMobile(
  item: { fullUrl: string; title?: string; type: 'image' | 'video'; format?: string },
  onStatus?: (msg: string) => void
): Promise<MobileExportResult> {
  const cleanTitle = (item.title || 'lembranca').replace(/[^a-zA-Z0-9_-]/g, '_');
  onStatus?.('Baixando arquivo...');

  const res = await fetch(item.fullUrl);
  if (!res.ok) throw new Error('Erro ao baixar arquivo');
  const rawBlob = await res.blob();
  const isVideo = item.type === 'video' || (rawBlob.type || '').startsWith('video/');

  if (!isVideo) {
    onStatus?.('Convertendo foto para JPG...');
    try {
      const jpgBlob = await convertImageBlobToJpeg(rawBlob);
      return {
        blob: jpgBlob,
        filename: `${cleanTitle}.jpg`,
        mimeType: 'image/jpeg',
        ext: 'jpg',
      };
    } catch {
      const fallbackExt = item.format || 'jpg';
      return {
        blob: rawBlob,
        filename: `${cleanTitle}.${fallbackExt}`,
        mimeType: rawBlob.type || 'image/jpeg',
        ext: fallbackExt,
      };
    }
  }

  const isWebm =
    (item.format || '').toLowerCase() === 'webm' || (rawBlob.type || '').includes('webm');
  if (!isWebm) {
    const mp4Blob =
      rawBlob.type === 'video/mp4' ? rawBlob : new Blob([rawBlob], { type: 'video/mp4' });
    return {
      blob: mp4Blob,
      filename: `${cleanTitle}.mp4`,
      mimeType: 'video/mp4',
      ext: 'mp4',
    };
  }

  onStatus?.('Convertendo vídeo para MP4...');
  const converted = await convertVideoBlobToMp4(rawBlob, (pct) =>
    onStatus?.(`Convertendo vídeo para MP4 (${pct}%)...`)
  );
  return {
    blob: converted.blob,
    filename: `${cleanTitle}.${converted.ext}`,
    mimeType: converted.mimeType,
    ext: converted.ext,
  };
}
