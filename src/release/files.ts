import {readFile, writeFile, realpath, mkdir} from 'node:fs/promises';
import path from 'node:path';
import semver from 'semver';
import type {SimpleGit} from 'simple-git';
import type {ReleaseConfig} from '#@/config/definitions.js';
import {updateChangelog} from './notes.js';

/** Resolve paths and symlinks before reading or writing a release artifact. */
export async function releaseFile(root: string, name: string): Promise<string> {
    const absoluteRoot = path.resolve(root);
    const canonicalRoot = await realpath(absoluteRoot);
    const file = path.resolve(root, name);
    const within = (candidate: string, base = absoluteRoot): boolean => {
        const relative = path.relative(base, candidate);
        return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`)
            && !path.isAbsolute(relative) && relative.split(path.sep)[0].toLowerCase() !== '.git';
    };
    if (!within(file)) {
        throw new Error(`Release file must stay within the project: ${name}`);
    }
    let current = file;
    while (current !== absoluteRoot) {
        try {
            const resolved = await realpath(current);
            if (!within(resolved, canonicalRoot)) {
                throw new Error(`Release file resolves outside the project: ${name}`);
            }
            break;
        } catch (error) {
            if (typeof error !== 'object' || error === null || !('code' in error) || error.code !== 'ENOENT') {
                throw error;
            }
            current = path.dirname(current);
        }
    }
    return file;
}

function glob(pattern: string): RegExp {
    let expression = '';
    for (let index = 0; index < pattern.length; index++) {
        const char = pattern[index];
        if (char === '*' && pattern[index + 1] === '*') {
            index++;
            if (pattern[index + 1] === '/') {
                index++;
                expression += '(?:.*/)?';
            } else {
                expression += '.*';
            }
        } else if (char === '*') {
            expression += '[^/]*';
        } else if (char === '?') {
            expression += '[^/]';
        } else {
            expression += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        }
    }
    return new RegExp(`^${expression}$`);
}

export function updateAnnotatedVersions(content: string, version: string, date: string): string {
    const parsed = semver.parse(version);
    if (parsed === null) {
        throw new Error('Invalid version for extra-file update');
    }
    type Scope = 'version' | 'major' | 'minor' | 'patch' | 'date' | 'version-date';
    const eol = content.includes('\r\n') ? '\r\n' : '\n';
    let block: Scope | undefined;
    const output = content.split(/\r?\n/).map(line => {
        const opening = line.match(/x-release-please-start-(version-date|version|major|minor|patch|date)\b/);
        if (opening !== null) {
            if (block !== undefined) {
                throw new Error('Nested extra-file version blocks are not supported');
            }
            block = opening[1] as Scope;
            return line;
        }
        if (line.includes('x-release-please-end')) {
            if (block === undefined) {
                throw new Error('Extra-file version block has no opening marker');
            }
            block = undefined;
            return line;
        }
        const inline = line.match(/x-release-please-(version-date|version|major|minor|patch|date)\b/);
        const scope = inline === null ? block : inline[1] as Scope;
        if (scope === undefined) {
            return line;
        }
        if (scope === 'date' || scope === 'version-date') {
            line = line.replace(/\d{4}-\d{2}-\d{2}/, date);
        }
        if (scope === 'date') {
            return line;
        }
        return scope === 'version' || scope === 'version-date'
            ? line.replace(/\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?/, version)
            : line.replace(/\b\d+\b/, String(parsed[scope]));
    });
    if (block !== undefined) {
        throw new Error('Extra-file version block is missing x-release-please-end');
    }
    return output.join(eol);
}

export interface ReleaseFilesPlan {
    files: string[];
    apply(): Promise<void>;
}

/** Validate and parse every artifact before any artifact contents are written. */
export async function planReleaseFiles(root: string, git: SimpleGit, cfg: ReleaseConfig, version: string,
    notes: string, ownedFiles: string[], date = new Date().toISOString().slice(0, 10)): Promise<ReleaseFilesPlan> {
    const updates = new Map<string, string>();
    for (const file of ownedFiles) {
        await releaseFile(root, file);
    }
    const identity = async (file: string): Promise<string> => {
        try {
            return await realpath(file);
        } catch (error) {
            if (typeof error !== 'object' || error === null || !('code' in error) || error.code !== 'ENOENT') {
                throw error;
            }
            return path.resolve(root, file);
        }
    };
    const owned = new Set(await Promise.all(ownedFiles.map(file => identity(path.resolve(root, file)))));
    const changelog = cfg.skipChangelog ? undefined : await releaseFile(root, cfg.changelogPath);
    const changelogIdentity = changelog === undefined ? undefined : await identity(changelog);
    if (changelogIdentity !== undefined && owned.has(changelogIdentity)) {
        throw new Error('Changelog path conflicts with a version file');
    }
    const tracked = (await git.raw(['ls-files', '-z'])).split('\0').filter(Boolean);
    const extras = new Set<string>();
    for (const pattern of cfg.extraFiles) {
        const normalized = pattern.replace(/\\/g, '/');
        await releaseFile(root, normalized);
        if (/[*?]/.test(normalized)) {
            const matches = tracked.filter(file => glob(normalized).test(file));
            if (matches.length === 0) {
                throw new Error(`Extra-file pattern matched no tracked files: ${pattern}`);
            }
            matches.forEach(file => extras.add(file));
        } else {
            extras.add(normalized);
        }
    }
    const updatedTargets = new Set<string>();
    for (const name of extras) {
        const file = await releaseFile(root, name);
        const target = await identity(file);
        if (owned.has(target) || target === changelogIdentity || updatedTargets.has(target)) {
            continue;
        }
        updatedTargets.add(target);
        const original = await readFile(file, 'utf8');
        let updated: string;
        if (path.extname(file).toLowerCase() === '.json') {
            const object: unknown = JSON.parse(original);
            if (typeof object !== 'object' || object === null || Array.isArray(object)) {
                throw new Error(`Extra JSON file must contain an object: ${name}`);
            }
            updated = `${JSON.stringify({...object, version}, null, 2)}\n`;
        } else {
            updated = updateAnnotatedVersions(original, version, date);
        }
        if (updated !== original) {
            updates.set(file, updated);
        }
    }
    if (changelog !== undefined) {
        let previous = '';
        try {
            previous = await readFile(changelog, 'utf8');
        } catch (error) {
            if (typeof error !== 'object' || error === null || !('code' in error) || error.code !== 'ENOENT') {
                throw error;
            }
        }
        const next = updateChangelog(previous, notes, version);
        if (previous !== next) {
            updates.set(changelog, next);
        }
    }
    return {files: [...updates.keys()], async apply() {
        for (const [file, content] of updates) {
            await mkdir(path.dirname(file), {recursive: true});
            await writeFile(file, content, 'utf8');
        }
    }};
}
