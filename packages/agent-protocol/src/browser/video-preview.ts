// The HTML preview shell embeds this function in its sandbox, so keep it self-contained.
export function prepareVideoPreview(video: HTMLVideoElement) {
  if (!video.isConnected || video.poster || video.autoplay || !video.paused || video.seeking ||
      video.currentTime !== 0 || video.played.length || !Number.isFinite(video.duration) || video.duration <= 0) return;
  try {
    video.currentTime = Math.min(0.1, video.duration / 2);
  } catch {
    // A non-seekable source can still be played with the native controls.
  }
}
