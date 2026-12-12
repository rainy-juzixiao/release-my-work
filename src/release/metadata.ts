import semver from 'semver';

export function releaseBranch(base: string): string {
    return `release-my-work--branches--${base}`;
}

export function releaseMarker(version: string): string {
    return `<!-- release-my-work: ${JSON.stringify({version})} -->`;
}

/** Read our hidden version record while retaining legacy version branches. */
export function releaseVersion(head: string, body: string, base: string): string | null {
    const legacy = head.startsWith('release/') ? head.slice('release/'.length) : '';
    const legacyVersion = semver.valid(legacy) === legacy ? legacy : null;
    if (head !== releaseBranch(base) && legacyVersion === null) {
        return null;
    }
    const marker = body.match(/<!-- release-my-work: (.*?) -->/);
    if (marker !== null) {
        try {
            const value = (JSON.parse(marker[1]) as {version?: unknown}).version;
            return typeof value === 'string' && semver.valid(value) === value ? value : null;
        } catch {
            return null;
        }
    }
    return legacyVersion;
}
