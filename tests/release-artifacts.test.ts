import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {defaultConfig} from '#@/config/definitions.js';
import {parseCommit} from '#@/conventional.js';
import {openGit} from '#@/git.js';
import {nodeAdapter} from '#@/project/node.js';
import {buildNotes, reviewedNotes, wrapNotes, updateChangelog} from '#@/release/notes.js';
import {planReleaseFiles, releaseFile, updateAnnotatedVersions} from '#@/release/files.js';

describe('shared release notes', () => {
    const options = {version: '2.3.4', tag: 'v2.3.4', previousTag: 'v2.3.3', target: 'abc123',
        repo: 'example/fixture', date: '2026-12-12'};
    it('groups visible changes, preserves hidden breaking details, and links commits and tags', async () => {
        const cfg = structuredClone(defaultConfig);
        cfg.changelogHost = 'https://github.example.test/';
        const notes = await buildNotes([
            parseCommit('fix(api): handle null', 'abcd1234')!,
            parseCommit('chore: internal cleanup', 'bbbb1234')!,
            parseCommit('chore!: remove API\n\nBREAKING-CHANGE: use the new API instead', 'cccc1234')!,
            parseCommit('feat: new API', 'dddd1234')!,
        ], cfg, options);
        expect(notes).toContain('## 2.3.4 (2026-12-12)');
        expect(notes).toContain('### BREAKING CHANGES\n\n- use the new API instead');
        expect(notes).not.toContain('internal cleanup');
        expect(notes).toContain('### Bug Fixes\n\n- **api:** handle null');
        expect(notes.indexOf('### Features')).toBeLessThan(notes.indexOf('### Bug Fixes'));
        expect(notes).toContain('https://github.example.test/example/fixture/commit/abcd1234');
        expect(notes).toContain('/compare/v2.3.3...v2.3.4');
    });

    it('merges section names and respects date and visibility configuration', async () => {
        const cfg = structuredClone(defaultConfig);
        cfg.pullRequest.date = false;
        cfg.changelogSections = [{type: 'feat', section: 'Changes', hidden: false},
            {type: 'fix', section: 'Changes', hidden: false}, {type: 'docs', section: 'Hidden', hidden: true}];
        const notes = await buildNotes([parseCommit('fix: bug', 'abc')!, parseCommit('feat: feature', 'def')!,
            parseCommit('docs: omit me', 'ghi')!], cfg, {...options, repo: undefined});
        expect(notes).toMatch(/^## 2.3.4\n/);
        expect(notes.match(/### Changes/g)).toHaveLength(1);
        expect(notes).not.toContain('omit me');
        expect(notes).not.toContain('http');
    });

    it('calls GitHub notes generation with an exact target SHA and previous tag', async () => {
        const cfg = structuredClone(defaultConfig); cfg.changelogType = 'github';
        const api = {generateNotes: jest.fn(async () => '## API-generated notes')};
        const notes = await buildNotes([], cfg, options, api);
        expect(api.generateNotes).toHaveBeenCalledWith({tag: 'v2.3.4', target: 'abc123', previousTag: 'v2.3.3'});
        expect(notes).toContain('API-generated notes');
        api.generateNotes.mockClear();
        expect(await buildNotes([], cfg, {...options, preview: true}, api)).toContain('will be generated');
        expect(api.generateNotes).not.toHaveBeenCalled();
        await expect(buildNotes([], cfg, options)).rejects.toThrow('requires GitHub authentication');
    });

    it('preserves the reviewed block and rejects malformed blocks', () => {
        const notes = '## 2.3.4\n\nApproved release text';
        expect(reviewedNotes(`Custom header\n${wrapNotes(notes)}\nFooter`)).toBe(notes);
        expect(reviewedNotes('Legacy PR')).toBeNull();
        expect(() => reviewedNotes('<!-- release-my-work-notes:start -->')).toThrow('invalid');
        expect(() => reviewedNotes(`${wrapNotes(notes)}\n${wrapNotes(notes)}`)).toThrow('invalid');
        expect(() => reviewedNotes(wrapNotes(''))).toThrow('empty');
    });
});

describe('changelog updates', () => {
    const entry = '## 2.3.4 (2026-12-12)\n\n### Features\n\n- New API';
    it('creates a changelog and keeps the update idempotent', () => {
        const first = updateChangelog('', entry, '2.3.4');
        expect(first).toBe(`# Changelog\n\n${entry}\n`);
        expect(updateChangelog(first, entry, '2.3.4')).toBe(first);
    });
    it('retains the preamble and historical entries when prepending or replacing a version', () => {
        const old = '# Changelog\n\nProject release history.\n\n## [2.3.3](https://example.test)\n\n- Previous release\n';
        const updated = updateChangelog(old, entry, '2.3.4');
        expect(updated).toContain('Project release history.');
        expect(updated).toContain('Previous release');
        const replaced = updateChangelog(updated, entry.replace('New API', 'Reviewed API'), '2.3.4');
        expect(replaced).not.toContain('New API');
        expect(replaced).toContain('Reviewed API');
        expect(replaced.match(/## 2.3.4/g)).toHaveLength(1);
        expect(replaced).toContain('## [2.3.3]');
    });
    it('retains CRLF line endings and legacy H3 version headers', () => {
        const old = '# Changelog\r\n\r\n### v2.3.3\r\n\r\nOld notes\r\n';
        const next = updateChangelog(old, entry, '2.3.4');
        expect(next.replace(/\r\n/g, '')).not.toContain('\n');
        expect(next).toContain('### v2.3.3');
    });
});

describe('generic version annotations', () => {
    it('only changes annotated lines and supports numeric/date components', () => {
        const original = 'unchanged = "1.0.0"\r\nversion = "v1.0.0" # x-release-please-version\r\n'
            + 'major = 1 # x-release-please-major\r\nminor = 0 # x-release-please-minor\r\n'
            + 'patch = 0 # x-release-please-patch\r\n"1.0.0" "2020-01-01" # x-release-please-version-date\r\n';
        const updated = updateAnnotatedVersions(original, '2.3.4-rc.1+build.2', '2026-12-12');
        expect(updated).toContain('unchanged = "1.0.0"');
        expect(updated).toContain('version = "v2.3.4-rc.1+build.2"');
        expect(updated).toContain('major = 2');
        expect(updated).toContain('minor = 3');
        expect(updated).toContain('patch = 4');
        expect(updated).toContain('"2.3.4-rc.1+build.2" "2026-12-12"');
        expect(updated.replace(/\r\n/g, '')).not.toContain('\n');
    });
    it('updates explicit blocks and rejects unbalanced ones', () => {
        const content = '// x-release-please-start-version\na="1.0.0"\nb="1.0.1"\n// x-release-please-end\nc="1.0.0"\n';
        const next = updateAnnotatedVersions(content, '2.3.4', '2026-12-12');
        expect(next).toContain('a="2.3.4"\nb="2.3.4"');
        expect(next).toContain('c="1.0.0"');
        expect(() => updateAnnotatedVersions('// x-release-please-start-version\n1.0.0', '2.3.4', '2026-12-12')).toThrow('missing');
        expect(() => updateAnnotatedVersions('// x-release-please-end', '2.3.4', '2026-12-12')).toThrow('opening');
    });
});

describe('release artifact planning', () => {
    let temp: string;
    let root: string;
    const config = () => ({...structuredClone(defaultConfig), skipChangelog: true});
    const write = (name: string, contents: string) => {
        fs.mkdirSync(path.dirname(path.join(root, name)), {recursive: true});
        fs.writeFileSync(path.join(root, name), contents);
    };
    const read = (name: string) => fs.readFileSync(path.join(root, name), 'utf8');
    const track = () => execFileSync('git', ['add', '.'], {cwd: root, stdio: 'ignore'});
    beforeEach(() => {
        temp = fs.mkdtempSync(path.join(os.tmpdir(), 'release-artifacts-'));
        root = path.join(temp, 'repo'); fs.mkdirSync(root);
        execFileSync('git', ['init', '--initial-branch=main'], {cwd: root, stdio: 'ignore'});
    });
    afterEach(() => fs.rmSync(temp, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}));

    it('updates JSON and glob-matched annotated files only when the plan is applied', async () => {
        write('meta.json', '{"version":"1.0.0","dependencies":{"example":"1.0.0"}}');
        write('versions/root.txt', '1.0.0 # x-release-please-version\n');
        write('versions/nested/api.txt', 'major=1 # x-release-please-major\n');
        write('unrelated.txt', '1.0.0'); track();
        const cfg = config(); cfg.extraFiles = ['meta.json', 'versions/**/*.txt'];
        const plan = await planReleaseFiles(root, openGit(root), cfg, '2.3.4', '## 2.3.4', []);
        expect(read('versions/root.txt')).toContain('1.0.0');
        await plan.apply();
        expect(JSON.parse(read('meta.json'))).toEqual({version: '2.3.4', dependencies: {example: '1.0.0'}});
        expect(read('versions/root.txt')).toContain('2.3.4');
        expect(read('versions/nested/api.txt')).toContain('major=2');
        expect(read('unrelated.txt')).toBe('1.0.0');
        expect(fs.existsSync(path.join(root, 'CHANGELOG.md'))).toBe(false);
    });

    it('does not partially apply artifacts when another JSON file is invalid', async () => {
        write('good.json', '{"version":"1.0.0"}'); write('bad.json', '{broken'); track();
        const cfg = config(); cfg.extraFiles = ['good.json', 'bad.json'];
        await expect(planReleaseFiles(root, openGit(root), cfg, '2.3.4', '', [])).rejects.toThrow();
        expect(JSON.parse(read('good.json')).version).toBe('1.0.0');
    });

    it('does not clobber Node lockfile updates when they are also extra files', async () => {
        write('package.json', '{"version":"1.0.0"}');
        write('package-lock.json', '{"version":"1.0.0","packages":{"":{"version":"1.0.0"}}}'); track();
        const cfg = config(); cfg.extraFiles = ['*.json'];
        const owned = await nodeAdapter.getVersionFiles(root);
        const plan = await planReleaseFiles(root, openGit(root), cfg, '2.3.4', '', owned);
        await nodeAdapter.writeVersion(root, '2.3.4'); await plan.apply();
        expect(JSON.parse(read('package-lock.json')).packages[''].version).toBe('2.3.4');
        expect(plan.files).toEqual([]);
    });

    it('writes a configured changelog path while keeping old entries', async () => {
        write('history/releases.md', '# Changelog\n\n## 1.0.0\n\nOld notes\n'); track();
        const cfg = config(); cfg.skipChangelog = false; cfg.changelogPath = 'history/releases.md';
        const plan = await planReleaseFiles(root, openGit(root), cfg, '2.3.4', '## 2.3.4\n\nNew notes', []);
        await plan.apply();
        expect(read('history/releases.md')).toContain('Old notes');
        expect(read('history/releases.md')).toContain('New notes');
    });

    it.each(['../outside.json', '.git/config', '.GIT/config'])('rejects unsafe artifact paths: %s', async name => {
        const cfg = config(); cfg.extraFiles = [name];
        await expect(planReleaseFiles(root, openGit(root), cfg, '2.3.4', '', [])).rejects.toThrow(/project/);
    });

    it('rejects symlinks escaping the project', async () => {
        const external = path.join(temp, 'external'); fs.mkdirSync(external);
        fs.writeFileSync(path.join(external, 'meta.json'), '{"version":"1.0.0"}');
        fs.symlinkSync(external, path.join(root, 'linked'), 'junction');
        await expect(releaseFile(root, 'linked/meta.json')).rejects.toThrow('outside the project');
        expect(JSON.parse(fs.readFileSync(path.join(external, 'meta.json'), 'utf8')).version).toBe('1.0.0');
    });

    it('rejects missing files, unmatched globs, and changelog/version-file collisions', async () => {
        const cfg = config(); cfg.extraFiles = ['missing.json'];
        await expect(planReleaseFiles(root, openGit(root), cfg, '2.3.4', '', [])).rejects.toThrow();
        cfg.extraFiles = ['missing/*.json'];
        await expect(planReleaseFiles(root, openGit(root), cfg, '2.3.4', '', [])).rejects.toThrow('matched no tracked');
        write('package.json', '{"version":"1.0.0"}');
        cfg.extraFiles = []; cfg.skipChangelog = false; cfg.changelogPath = 'package.json';
        await expect(planReleaseFiles(root, openGit(root), cfg, '2.3.4', '', [path.join(root, 'package.json')])).rejects.toThrow('conflicts');
    });
});
