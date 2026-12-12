import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {openGit} from '#@/git.js';
import {defaultConfig} from '#@/config/definitions.js';
import {publishRelease, type PublishApi, type ReleasePullRequest, type ReleaseRecord} from '#@/release/publish.js';
import {releaseBranch, releaseMarker} from '#@/release/metadata.js';
import {wrapNotes, type NotesRequest} from '#@/release/notes.js';

describe('verified and resumable release publishing', () => {
    let temp: string;
    let repoPath: string;
    let remote: string;
    let pr: ReleasePullRequest;
    let release: ReleaseRecord | null;
    let api: jest.Mocked<PublishApi>;
    const cfg = () => structuredClone(defaultConfig);
    const git = (...args: string[]): string => execFileSync('git', args, {
        cwd: repoPath, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    const options = () => ({repo: 'example/fixture', repoPath, base: 'main',
        pullNumber: 42, deleteBranch: true});
    const publish = (config = cfg()) => publishRelease(openGit(repoPath), api, config, options());
    const remoteTags = () => git('ls-remote', '--tags', 'origin');

    beforeEach(() => {
        temp = fs.mkdtempSync(path.join(os.tmpdir(), 'release-publish-'));
        repoPath = path.join(temp, 'work');
        remote = path.join(temp, 'origin.git');
        fs.mkdirSync(repoPath);
        git('init', '--bare', remote);
        git('init', '--initial-branch=main');
        git('config', 'user.name', 'rainy-juzixiao');
        git('config', 'user.email', 'test@example.com');
        git('commit', '--allow-empty', '-m', 'initial');
        git('tag', 'v1.0.0');
        git('commit', '--allow-empty', '-m', 'feat: released feature');
        git('checkout', '-b', 'release/1.1.0');
        git('commit', '--allow-empty', '-m', 'chore(release): 1.1.0');
        const headSha = git('rev-parse', 'HEAD');
        git('checkout', 'main');
        git('merge', '--no-ff', 'release/1.1.0', '-m', 'Merge release PR');
        const mergeSha = git('rev-parse', 'HEAD');
        git('commit', '--allow-empty', '-m', 'fix: not in this release');
        git('remote', 'add', 'origin', remote);
        git('push', 'origin', 'main', 'release/1.1.0', '--tags');
        pr = {number: 42, merged: true, mergedAt: '2026-12-12T10:00:00Z', mergeSha, headSha, head: 'release/1.1.0',
            base: 'main', headRepository: 'example/fixture', labels: ['autorelease: pending', 'manual-label'], body: ''};
        release = null;
        api = {
            listPullRequests: jest.fn(async (_base: string, _head: string | undefined, _page: number, _perPage: number) => [42]),
            getPullRequest: jest.fn(async (_number: number) => pr),
            getRelease: jest.fn(async (_tag: string) => release),
            createRelease: jest.fn(async (_input: Parameters<PublishApi['createRelease']>[0]) => {
                release = {url: 'https://example.test/release'}; return release;
            }),
            addLabels: jest.fn(async (_, labels) => { pr.labels = [...new Set([...pr.labels, ...labels])]; }),
            removeLabel: jest.fn(async (_, label) => { pr.labels = pr.labels.filter(value => value !== label); }),
            generateNotes: jest.fn(async (_request: NotesRequest) => 'Generated GitHub notes'),
        };
    });
    afterEach(() => fs.rmSync(temp, {recursive: true, force: true}));

    it('tags the verified merge SHA, excludes later work, and preserves the checkout', async () => {
        const head = git('rev-parse', 'HEAD');
        const result = await publish();
        expect(result.sha).toBe(pr.mergeSha);
        expect(git('rev-parse', 'v1.1.0')).toBe(pr.mergeSha);
        expect(remoteTags()).toContain(`${pr.mergeSha}\trefs/tags/v1.1.0`);
        expect(git('rev-parse', 'HEAD')).toBe(head);
        expect(git('branch', '--show-current')).toBe('main');
        expect(api.createRelease.mock.calls[0][0].body).toContain('released feature');
        expect(api.createRelease.mock.calls[0][0].body).not.toContain('not in this release');
        expect(pr.labels).toEqual(['manual-label', 'autorelease: tagged']);
        expect(result.branchDeleted).toBe(true);
    });

    it('recovers after tag push succeeds but Release creation fails, then safely repeats', async () => {
        api.createRelease.mockRejectedValueOnce(new Error('temporary API failure'));
        await expect(publish()).rejects.toThrow('temporary API failure');
        expect(remoteTags()).toContain('refs/tags/v1.1.0');
        expect(pr.labels).toContain('autorelease: pending');
        expect(git('ls-remote', '--heads', 'origin', 'refs/heads/release/1.1.0')).not.toBe('');
        await publish();
        expect(api.createRelease.mock.calls[1][0].body).toContain('released feature');
        await publish();
        expect(api.createRelease).toHaveBeenCalledTimes(2);
        expect(pr.labels).toEqual(['manual-label', 'autorelease: tagged']);
    });

    it('pushes an existing correct local tag after an earlier interrupted push', async () => {
        git('tag', 'v1.1.0', pr.mergeSha!);
        await publish();
        expect(remoteTags()).toContain(`${pr.mergeSha}\trefs/tags/v1.1.0`);
    });

    it('rejects a tag pointing at a different commit without overwriting it', async () => {
        git('tag', 'v1.1.0', 'v1.0.0');
        git('push', 'origin', 'v1.1.0');
        await expect(publish()).rejects.toThrow('different commit');
        expect(api.createRelease).not.toHaveBeenCalled();
        expect(git('rev-parse', 'v1.1.0')).toBe(git('rev-parse', 'v1.0.0'));
    });

    it.each([
        {merged: false}, {base: 'other'}, {headRepository: 'fork/fixture'}, {head: 'chore/1.1.0'},
    ])('rejects a PR that does not establish a release: %j', async patch => {
        Object.assign(pr, patch);
        await expect(publish()).rejects.toThrow('not a matching merged release PR');
        expect(remoteTags()).not.toContain('refs/tags/v1.1.0');
    });

    it('rejects an explicit version that does not match the selected PR', async () => {
        await expect(publishRelease(openGit(repoPath), api, cfg(), {...options(), version: '1.2.0'}))
            .rejects.toThrow('not a matching merged release PR');
    });

    it('stops when the target branch cannot be fetched', async () => {
        pr.base = 'missing';
        await expect(publishRelease(openGit(repoPath), api, cfg(), {...options(), base: 'missing'})).rejects.toThrow();
        expect(remoteTags()).not.toContain('refs/tags/v1.1.0');
    });

    it('rejects a merge SHA outside the remote base history', async () => {
        git('checkout', '-b', 'unmerged');
        git('commit', '--allow-empty', '-m', 'feat: unrelated');
        pr.mergeSha = git('rev-parse', 'HEAD');
        await expect(publish()).rejects.toThrow();
        expect(api.createRelease).not.toHaveBeenCalled();
        expect(remoteTags()).not.toContain('refs/tags/v1.1.0');
    });

    it('does not create tags when the Release lookup fails authentication', async () => {
        api.getRelease.mockRejectedValueOnce(Object.assign(new Error('Bad credentials'), {status: 401}));
        await expect(publish()).rejects.toThrow('Bad credentials');
        expect(remoteTags()).not.toContain('refs/tags/v1.1.0');
        expect(git('tag')).not.toContain('v1.1.0');
    });

    it('automatically marks SemVer prereleases as prereleases', async () => {
        pr.head = 'release/1.1.0-rc.1';
        await publish();
        expect(api.createRelease.mock.calls[0][0]).toMatchObject({tag: 'v1.1.0-rc.1', prerelease: true});
    });

    it('respects no-prefix, skip-Release, skip-labeling, and branch retention options', async () => {
        const config = cfg();
        config.includeVInTag = false;
        config.github.skipGitHubRelease = true;
        config.skipLabeling = true;
        await publishRelease(openGit(repoPath), api, config, {...options(), deleteBranch: false});
        expect(remoteTags()).toContain('refs/tags/1.1.0');
        expect(api.getRelease).not.toHaveBeenCalled();
        expect(api.createRelease).not.toHaveBeenCalled();
        expect(api.addLabels).not.toHaveBeenCalled();
        expect(pr.labels).toContain('autorelease: pending');
        expect(git('ls-remote', '--heads', 'origin', 'refs/heads/release/1.1.0')).not.toBe('');
    });

    it('preserves newer work pushed to an already merged release branch', async () => {
        git('checkout', 'release/1.1.0');
        git('commit', '--allow-empty', '-m', 'fix: new branch work');
        git('push', 'origin', 'release/1.1.0');
        expect((await publish()).branchDeleted).toBe(false);
        expect(git('ls-remote', '--heads', 'origin', 'refs/heads/release/1.1.0')).not.toBe('');
    });

    it('recovers from a concurrent Release creation without creating duplicates', async () => {
        api.createRelease.mockImplementationOnce(async () => {
            release = {url: 'https://example.test/concurrent-release'};
            throw Object.assign(new Error('already exists'), {status: 422});
        });
        expect((await publish()).releaseUrl).toBe('https://example.test/concurrent-release');
        expect(api.createRelease).toHaveBeenCalledTimes(1);
    });

    it('retries label transitions after publishing without creating another Release', async () => {
        api.addLabels.mockRejectedValueOnce(new Error('label failure'));
        await expect(publish()).rejects.toThrow('label failure');
        expect(pr.labels).toContain('autorelease: pending');
        await publish();
        expect(api.createRelease).toHaveBeenCalledTimes(1);
        expect(pr.labels).toEqual(['manual-label', 'autorelease: tagged']);
    });

    it('honors a skip label on the PR itself', async () => {
        const config = cfg();
        config.pullRequest.skipLabel = 'do-not-release';
        pr.labels.push('do-not-release');
        await expect(publish(config)).rejects.toThrow('skip label');
        expect(api.getRelease).not.toHaveBeenCalled();
    });

    it('respects the search depth and verifies candidates instead of guessing from commit messages', async () => {
        const config = cfg();
        config.releaseSearchDepth = 2;
        pr.merged = false;
        api.listPullRequests.mockResolvedValue([41, 42]);
        await expect(publishRelease(openGit(repoPath), api, config, {...options(), pullNumber: undefined}))
            .rejects.toThrow('No matching merged release PR');
        expect(api.getPullRequest).toHaveBeenCalledTimes(2);
        expect(api.listPullRequests).toHaveBeenCalledWith('main', undefined, 1, 2);
    });

    it.each([true, false])('honors sequential-calls=%s for independent PR lookups', async sequentialCalls => {
        const config = cfg(); config.sequentialCalls = sequentialCalls;
        api.listPullRequests.mockResolvedValue([40, 41, 42, 43, 44, 45, 46]);
        let active = 0;
        let maximum = 0;
        api.getPullRequest.mockImplementation(async number => {
            active++;
            maximum = Math.max(maximum, active);
            await Promise.resolve();
            active--;
            return {...pr, number, merged: number === 42};
        });
        await publishRelease(openGit(repoPath), api, config, {...options(), pullNumber: undefined});
        expect(maximum).toBe(sequentialCalls ? 1 : 5);
    });

    it('selects the most recently merged PR rather than the most recently edited one', async () => {
        api.listPullRequests.mockResolvedValue([41, 42]);
        api.getPullRequest.mockImplementation(async number => ({...pr, number,
            mergedAt: number === 41 ? '2026-12-01T10:00:00Z' : '2026-12-12T10:00:00Z'}));
        const result = await publishRelease(openGit(repoPath), api, cfg(), {...options(), pullNumber: undefined});
        expect(result.pullNumber).toBe(42);
    });

    it('publishes a stable managed branch using its recorded version', async () => {
        pr.head = releaseBranch('main');
        pr.body = releaseMarker('1.1.0');
        expect((await publish()).tag).toBe('v1.1.0');
    });

    it('publishes the exact reviewed notes even when notes generation settings have changed', async () => {
        const notes = '## 1.1.0\n\nRelease notes approved by reviewers.';
        pr.body = `${releaseMarker('1.1.0')}\n${wrapNotes(notes)}`;
        const cfg = structuredClone(defaultConfig); cfg.changelogType = 'github';
        await publish(cfg);
        expect(api.createRelease.mock.calls[0][0].body).toBe(notes);
        expect(api.generateNotes).not.toHaveBeenCalled();
    });

    it('uses the GitHub notes API for legacy PRs without recorded release notes', async () => {
        const cfg = structuredClone(defaultConfig); cfg.changelogType = 'github';
        await publish(cfg);
        expect(api.generateNotes).toHaveBeenCalledWith({tag: 'v1.1.0', target: pr.mergeSha, previousTag: 'v1.0.0'});
        expect(api.createRelease.mock.calls[0][0].body).toContain('Generated GitHub notes');
    });

    it('publishes the updated version when a legacy PR was reused for a newer feature release', async () => {
        pr.body = releaseMarker('1.2.0');
        expect((await publish()).tag).toBe('v1.2.0');
    });

    it('rejects an unrecognized stable branch without a valid version record', async () => {
        pr.head = releaseBranch('main');
        await expect(publish()).rejects.toThrow('not a matching merged release PR');
        expect(api.createRelease).not.toHaveBeenCalled();
    });
});
