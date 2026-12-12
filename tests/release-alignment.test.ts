import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {parseCommit} from '#@/conventional.js';
import {computeNextVersion, versionOptionsFromConfig} from '#@/version.js';
import {defaultConfig} from '#@/config/definitions.js';
import {nodeAdapter} from '#@/project/node.js';
import {getLatestTag, openGit, scanGitHistory, scanReleaseHistory} from '#@/git.js';

const commit = (raw: string) => parseCommit(raw, 'abc123')!;

describe('version policy alignment', () => {
    it.each(['BREAKING CHANGE', 'BREAKING-CHANGE'])('recognizes %s in a commit footer', token => {
        const parsed = commit(`Fix: replace API\n\n${token}: old API removed`);
        expect(parsed.type).toBe('fix');
        expect(parsed.body).not.toContain('Fix: replace API');
        expect(computeNextVersion('1.2.3', [parsed])?.newVersion).toBe('2.0.0');
    });

    it.each(['deps', 'DEPS'])('releases dependency changes with %s', type => {
        expect(computeNextVersion('1.2.3', [commit(`${type}: update runtime`)])?.newVersion).toBe('1.2.4');
    });

    it('accepts the feature alias', () => {
        expect(computeNextVersion('1.2.3', [commit('Feature: new API')])?.newVersion).toBe('1.3.0');
    });

    it('uses the newest Release-As trailer, with config taking precedence', () => {
        const commits = [commit('chore: prepare\n\nrelease-as: 3.0.0-rc.1'),
            commit('chore: old request\n\nRelease-As: 2.0.0')];
        expect(computeNextVersion('1.2.3', commits)?.newVersion).toBe('3.0.0-rc.1');
        expect(computeNextVersion('1.2.3', commits, {releaseAs: '4.0.0'})?.newVersion).toBe('4.0.0');
    });

    it('rejects invalid explicit versions instead of silently choosing another', () => {
        expect(() => computeNextVersion('1.2.3', [commit('fix: bug')], {releaseAs: 'oops'})).toThrow('release-as');
        expect(() => computeNextVersion('1.2.3', [commit('chore: prepare\n\nRelease-As: invalid')])).toThrow('release-as');
        expect(() => computeNextVersion('invalid', [commit('fix: bug')])).toThrow('current version');
    });

    it('increments the existing prerelease without mutating the base version first', () => {
        expect(computeNextVersion('1.3.0-rc.1', [commit('fix: bug')], {
            prerelease: true, prereleaseType: 'rc',
        })?.newVersion).toBe('1.3.0-rc.2');
    });

    it('starts a new prerelease and promotes a prerelease to stable', () => {
        expect(computeNextVersion('1.2.3', [commit('feat: new API')], {
            prerelease: true, prereleaseType: 'rc',
        })?.newVersion).toBe('1.3.0-rc.0');
        expect(computeNextVersion('1.3.0-rc.2', [commit('fix: bug')])?.newVersion).toBe('1.3.0');
    });

    it('passes configured version options consistently', () => {
        const options = versionOptionsFromConfig({...defaultConfig, releaseAs: '5.0.0', prereleaseType: 'rc'});
        expect(computeNextVersion('1.0.0', [], options)?.newVersion).toBe('5.0.0');
        expect(options.prereleaseType).toBe('rc');
    });
});

describe('release files and history', () => {
    let dir: string;
    const git = (...args: string[]) => execFileSync('git', args, {
        cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    const writeJson = (file: string, contents: unknown) =>
        fs.writeFileSync(path.join(dir, file), JSON.stringify(contents));
    const readJson = (file: string) => JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-alignment-')); });
    afterEach(() => fs.rmSync(dir, {recursive: true, force: true}));

    it.each([1, 2, 3])('updates npm lockfile v%i root versions while preserving dependencies', async lockfileVersion => {
        writeJson('package.json', {name: 'fixture', version: '1.0.0'});
        for (const name of ['package-lock.json', 'npm-shrinkwrap.json']) {
            writeJson(name, {version: '1.0.0', lockfileVersion,
                ...(lockfileVersion > 1 ? {packages: {'': {version: '1.0.0'},
                    'node_modules/example': {version: '7.0.0'}}} : {}),
                dependencies: {example: {version: '7.0.0'}},
            });
        }
        await nodeAdapter.writeVersion(dir, '1.1.0');
        expect(readJson('package.json').version).toBe('1.1.0');
        for (const name of ['package-lock.json', 'npm-shrinkwrap.json']) {
            const lock = readJson(name);
            expect(lock.version).toBe('1.1.0');
            expect(lock.dependencies.example.version).toBe('7.0.0');
            if (lockfileVersion > 1) {
                expect(lock.packages[''].version).toBe('1.1.0');
                expect(lock.packages['node_modules/example'].version).toBe('7.0.0');
            }
        }
        expect(await nodeAdapter.getVersionFiles(dir)).toHaveLength(3);
    });

    it('does not create absent lockfiles', async () => {
        writeJson('package.json', {version: '1.0.0'});
        await nodeAdapter.writeVersion(dir, '1.1.0');
        expect(await nodeAdapter.getVersionFiles(dir)).toEqual([`${dir}/package.json`]);
    });

    it('does not change package.json when a lockfile cannot be parsed', async () => {
        writeJson('package.json', {version: '1.0.0'});
        fs.writeFileSync(path.join(dir, 'package-lock.json'), '{broken');
        await expect(nodeAdapter.writeVersion(dir, '1.1.0')).rejects.toThrow();
        expect(readJson('package.json').version).toBe('1.0.0');
    });

    describe('Git history', () => {
        beforeEach(() => {
            git('init', '--initial-branch=main');
            git('config', 'user.name', 'rainy-juzixiao');
            git('config', 'user.email', 'test@example.com');
            git('commit', '--allow-empty', '-m', 'initial');
            git('tag', 'v1.0.0');
        });

        it('reads commit bodies for breaking changes and Release-As', async () => {
            git('commit', '--allow-empty', '-m', 'fix: new API', '-m', 'BREAKING-CHANGE: removed API\nRelease-As: 2.5.0');
            const scan = await scanGitHistory({repoPath: dir});
            expect(scan.commits[0].breaking).toBe(true);
            expect(computeNextVersion(scan.latestTag, scan.commits)?.newVersion).toBe('2.5.0');
        });

        it('ignores tags on other branches and recognizes prerelease tags', async () => {
            git('checkout', '-b', 'other');
            git('commit', '--allow-empty', '-m', 'feat: future');
            git('tag', 'v99.0.0');
            git('checkout', 'main');
            git('commit', '--allow-empty', '-m', 'feat: next');
            git('tag', 'v1.1.0-rc.10');
            git('tag', 'v1.1.0-rc.2');
            expect(await getLatestTag(openGit(dir))).toBe('v1.1.0-rc.10');
        });

        it('limits commits inside the release range instead of including older releases', async () => {
            git('commit', '--allow-empty', '-m', 'fix: included');
            expect((await scanGitHistory({repoPath: dir, maxCount: 500})).commits).toHaveLength(1);
            await expect(scanGitHistory({repoPath: dir, maxCount: 0})).rejects.toThrow('positive integer');
        });

        it('distinguishes limited previews from complete release history', async () => {
            git('commit', '--allow-empty', '-m', 'feat!: older breaking change');
            git('commit', '--allow-empty', '-m', 'fix: recent fix');
            const scan = await scanGitHistory({repoPath: dir, maxCount: 1});
            expect(scan.commits).toHaveLength(1);
            expect(scan.truncated).toBe(true);
            await expect(scanReleaseHistory({repoPath: dir}, 1)).rejects.toThrow('commit-search-depth');
            const complete = await scanReleaseHistory({repoPath: dir}, 2);
            expect(complete.truncated).toBe(false);
            expect(complete.commits).toHaveLength(2);
        });

        it('resolves tags and history against an explicit end ref', async () => {
            git('commit', '--allow-empty', '-m', 'fix: older');
            const end = git('rev-parse', 'HEAD');
            git('commit', '--allow-empty', '-m', 'feat: newer');
            git('tag', 'v2.0.0');
            const scan = await scanGitHistory({repoPath: dir, to: end});
            expect(scan.latestTag).toBe('v1.0.0');
            expect(scan.commits.map(c => c.description)).toEqual(['older']);
        });
    });
});
