/**
 * The image name the API asks for when it wants a commit of the gitvise repository typechecked and tested. It is
 * the sandbox image with that repository's dependencies installed (see ../../check/Dockerfile).
 */
export const CHECK_IMAGE = 'gitvise-check';

/** A check could not be placed. The message reaches the API, which records the check as one that could not run. */
export class CheckContainerMissing extends Error {
  readonly status = 503;
  readonly code = 'CHECK_CONTAINER_MISSING';
}

/**
 * Which container adapter runs a request for `image`. A check run goes to the check container or nowhere: the
 * plain sandbox has no dependencies installed, so running a check there would fail for a reason that says nothing
 * about the commit.
 */
export function sandboxForImage<T>(image: string, sandbox: T, checks: T | undefined): T {
  if (image !== CHECK_IMAGE) {
    return sandbox;
  }
  if (checks === undefined) {
    throw new CheckContainerMissing('the check container is not deployed here');
  }
  return checks;
}
