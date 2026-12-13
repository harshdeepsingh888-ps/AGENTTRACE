/**
 * The package version, sent in the User-Agent header. A constant rather
 * than a read of package.json, so it works the same from the tsup build
 * and from source; a test keeps it equal to package.json.
 */
export const SDK_VERSION = "0.2.0";

export const USER_AGENT = `agenttrace-sdk-js/${SDK_VERSION}`;
