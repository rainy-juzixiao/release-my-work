import type {ConventionalCommit} from '#@/conventional.js';
import type {ReleaseConfig} from '#@/config/definitions.js';

export interface NotesRequest {
    tag: string;
    target: string;
    previousTag?: string;
}

export interface NotesApi {
    generateNotes(request: NotesRequest): Promise<string>;
}

export interface NotesOptions {
    version: string;
    tag: string;
    target: string;
    previousTag: string | null;
    repo?: string;
    date?: string;
    preview?: boolean;
}

const start = '<!-- release-my-work-notes:start -->';
const end = '<!-- release-my-work-notes:end -->';

export function wrapNotes(notes: string): string {
    return `${start}\n${notes.trim()}\n${end}`;
}

export function reviewedNotes(body: string): string | null {
    if (!body.includes(start) && !body.includes(end)) {
        return null;
    }
    if (body.split(start).length !== 2 || body.split(end).length !== 2 || body.indexOf(end) < body.indexOf(start)) {
        throw new Error('Release PR has an invalid release-notes block');
    }
    const notes = body.slice(body.indexOf(start) + start.length, body.indexOf(end)).trim();
    if (notes === '') {
        throw new Error('Release PR has an empty release-notes block');
    }
    return notes;
}

/** Build one notes entry used by the PR, optional changelog file, and Release. */
export async function buildNotes(commits: ConventionalCommit[], cfg: ReleaseConfig,
    options: NotesOptions, api?: NotesApi): Promise<string> {
    const date = cfg.pullRequest.date ? ` (${options.date ?? new Date().toISOString().slice(0, 10)})` : '';
    const heading = `## ${options.version}${date}`;
    if (cfg.changelogType === 'github') {
        if (options.preview === true) {
            return `${heading}\n\nGitHub release notes will be generated when this PR is created or updated.`;
        }
        if (api === undefined) {
            throw new Error('changelog-type github requires GitHub authentication and repository information');
        }
        const notes = await api.generateNotes({tag: options.tag, target: options.target,
            previousTag: options.previousTag ?? undefined});
        return `${heading}\n\n${notes.trim()}`;
    }
    const repoUrl = options.repo === undefined ? undefined
        : `${cfg.changelogHost.replace(/\/$/, '')}/${options.repo.split('/').map(encodeURIComponent).join('/')}`;
    const link = (commit: ConventionalCommit): string => repoUrl === undefined ? ''
        : ` ([${commit.hash.slice(0, 7)}](${repoUrl}/commit/${encodeURIComponent(commit.hash)}))`;
    const lines = [heading];
    if (repoUrl !== undefined && options.previousTag !== null) {
        lines.push(`[Compare changes](${repoUrl}/compare/${encodeURIComponent(options.previousTag)}...${encodeURIComponent(options.tag)})`);
    }
    const breaking = commits.filter(commit => commit.breaking).map(commit => {
        const details = commit.footers.filter(footer => /^BREAKING[ -]CHANGE$/i.test(footer.token)).map(footer => footer.value);
        return `- ${details.length === 0 ? commit.description : details.join('; ')}${link(commit)}`;
    });
    if (breaking.length > 0) {
        lines.push(`### BREAKING CHANGES\n\n${breaking.join('\n')}`);
    }
    const groups = new Map<string, string[]>();
    for (const section of cfg.changelogSections.filter(section => !section.hidden)) {
        const items = commits.filter(commit => commit.type === section.type).map(commit =>
            `- ${commit.scope !== null && commit.scope !== '' ? `**${commit.scope}:** ` : ''}${commit.description}${link(commit)}`);
        if (items.length > 0) {
            groups.set(section.section, [...groups.get(section.section) ?? [], ...items]);
        }
    }
    for (const [section, items] of groups) {
        lines.push(`### ${section}\n\n${items.join('\n')}`);
    }
    return lines.join('\n\n');
}

/** Replace a version entry on retry while retaining preamble and older entries. */
export function updateChangelog(previous: string, entry: string, version: string): string {
    const eol = previous.includes('\r\n') ? '\r\n' : '\n';
    const content = previous.replace(/\r\n/g, '\n');
    const headers = [...content.matchAll(/^#{2,3}\s+\[?v?(\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?)(?:\]|\s|$).*$/gm)];
    const current = headers.findIndex(header => header[1] === version);
    let result: string;
    if (current >= 0) {
        result = `${content.slice(0, headers[current].index).trimEnd()}\n\n${entry.trim()}\n\n${content.slice(headers[current + 1]?.index ?? content.length).trimStart()}`;
    } else if (headers[0] !== undefined) {
        result = `${content.slice(0, headers[0].index).trimEnd()}\n\n${entry.trim()}\n\n${content.slice(headers[0].index).trimStart()}`;
    } else {
        const preamble = content.trimEnd();
        result = `${preamble === '' ? '# Changelog' : preamble}\n\n${entry.trim()}`;
    }
    return `${result.trim()}\n`.replace(/\n/g, eol);
}
