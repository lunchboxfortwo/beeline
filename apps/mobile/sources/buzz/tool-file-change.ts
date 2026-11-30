import { stripRecognizedDisplayPrefix } from './tool-display-paths';

/** The sheet line for an edit or write step whose runtime sent no diff. */
export function fileChangeNotCapturedBlock(path: string | undefined, running: boolean) {
  return {
    kind: 'empty' as const,
    heading: running ? 'Change not captured yet' : 'Change not captured',
    detail: path
      ? `The agent's runtime did not send the change to ${stripRecognizedDisplayPrefix(path)}.`
      : "The agent's runtime did not send this change.",
  };
}
