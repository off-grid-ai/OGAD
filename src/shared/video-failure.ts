/** What the chat says when a video was not made. Chosen by code where it failed (Pro video/failure.ts). */
export const VIDEO_FAILURE_LINES = {
  load: 'The video model could not load. In Models, choose another video model or download its files again. Technical details are in the app log.',
  busy: 'A video is still running or stopping. Wait for it to stop, then try again.',
  memory:
    'There is not enough free memory for this video. Use a smaller video model or reduce the video size in Video options.',
  engine:
    'The video engine or encoder is unavailable. Update Off Grid AI Desktop, then try again. Technical details are in the app log.',
  model: 'Choose a complete video model in Models, then try again.',
  other:
    'Video generation failed. Check the selected video model, then try again. Technical details are in the app log.'
} as const
