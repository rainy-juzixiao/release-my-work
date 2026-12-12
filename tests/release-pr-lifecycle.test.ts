import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {openGit} from '#@/git.js';
import {defaultConfig} from '#@/config/definitions.js';
import {nodeAdapter} from '#@/project/node.js';
import {releaseBranch, releaseMarker, releaseVersion} from '#@/release/metadata.js';
import {runReleasePr, type ManagedPullRequest, type PrContent, type ReleasePrApi} from '#@/release/pull-request.js';
import {reviewedNotes, type NotesRequest} from '#@/release/notes.js';

jest.setTimeout(20000);

describe('release PR lifecycle', () => {
    let temp: string;
    let dir: string;
    let prs: ManagedPullRequest[];
    let api: jest.Mocked<ReleasePrApi>;
    const git = (...args: string[]): string => execFileSync('git', args, {
        cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    const config = () => structuredClone(defaultConfig);
    const branch = releaseBranch('main');
    const tip = (head = branch) => git('ls-remote', '--heads', 'origin', `refs/heads/${head}`).split(/\s+/)[0];
    const options = () => ({repo: 'example/fixture', repoPath: dir, base: 'main'});
    const run = (cfg = config()) => runReleasePr(openGit(dir), api, cfg, options());
    const pushMain = (message: string) => {
        git('commit', '--allow-empty', '-m', message);
        git('push', 'origin', 'main');
    };
    const record = (content: PrContent, number: number): ManagedPullRequest => ({number, state: 'open', merged: false,
        head: content.head, headSha: tip(content.head), base: content.base, body: content.body,
        headRepository: 'example/fixture', labels: [], url: `https://example.test/pull/${number}`});

    beforeEach(() => {
        temp = fs.mkdtempSync(path.join(os.tmpdir(), 'release-pr-lifecycle-'));
        dir = path.join(temp, 'work');
        fs.mkdirSync(dir);
        git('init', '--bare', path.join(temp, 'remote.git'));
        git('init', '--initial-branch=main');
        git('config', 'user.name', 'rainy-juzixiao');
        git('config', 'user.email', 'test@example.com');
        fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({version: '1.0.0'}));
        fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({version: '1.0.0', packages: {'': {version: '1.0.0'}}}));
        git('add', '.');
        git('commit', '-m', 'chore: initialize');
        git('tag', 'v1.0.0');
        git('remote', 'add', 'origin', path.join(temp, 'remote.git'));
        pushMain('fix: released bug fix');
        git('push', 'origin', '--tags');
        prs = [];
        api = {
            list: jest.fn(async (_base: string, _page: number, _perPage: number) => prs),
            create: jest.fn(async (content: PrContent) => {
                const pr = record(content, 42); prs.push(pr); return {number: pr.number, url: pr.url};
            }),
            update: jest.fn(async (number: number, content: PrContent) => {
                const previous = prs.find(pr => pr.number === number)!;
                Object.assign(previous, record(content, number), {labels: previous.labels});
                return {number, url: previous.url};
            }),
            addLabels: jest.fn(async (number: number, labels: string[]) => {
                const pr = prs.find(pr => pr.number === number)!;
                pr.labels = [...new Set([...pr.labels, ...labels])];
            }),
            isPublished: jest.fn(async (_tag: string, _skip: boolean) => true),
            generateNotes: jest.fn(async (_request: NotesRequest) => 'Generated GitHub notes'),
        };
    });
    afterEach(() => {
        jest.restoreAllMocks();
        fs.rmSync(temp, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
    });

    it('creates a pending PR without tagging, switching checkout, or staging user files', async () => {
        const head = git('rev-parse', 'HEAD');
        fs.writeFileSync(path.join(dir, 'user.txt'), 'uncommitted');
        git('add', 'user.txt');
        fs.writeFileSync(path.join(dir, 'untracked.txt'), 'untouched');
        const status = git('status', '--porcelain');
        expect((await run()).status).toBe('created');
        expect(git('rev-parse', 'HEAD')).toBe(head);
        expect(git('status', '--porcelain')).toBe(status);
        expect(git('tag')).toBe('v1.0.0');
        expect(prs[0].labels).toEqual(['autorelease: pending']);
        expect(prs[0].head).toBe(branch);
        expect(releaseVersion(prs[0].head, prs[0].body, 'main')).toBe('1.0.1');
        git('fetch', '--no-tags', 'origin', `refs/heads/${branch}`);
        expect(JSON.parse(git('show', 'FETCH_HEAD:package.json')).version).toBe('1.0.1');
        expect(JSON.parse(git('show', 'FETCH_HEAD:package-lock.json')).version).toBe('1.0.1');
        expect(git('show', '--format=%an|%cn', '--no-patch', 'FETCH_HEAD')).toBe('rainy-juzixiao|rainy-juzixiao');
        expect(git('show', 'FETCH_HEAD:CHANGELOG.md').trim()).toBe(`# Changelog\n\n${reviewedNotes(prs[0].body)}`);
    });

    it('uses GitHub notes in both the PR and changelog and actually updates extra files', async () => {
        fs.writeFileSync(path.join(dir, 'metadata.json'), '{"version":"1.0.0","keep":"untouched"}');
        fs.writeFileSync(path.join(dir, 'version.txt'), 'version=1.0.0 # x-release-please-version\n');
        git('add', 'metadata.json', 'version.txt'); git('commit', '-m', 'chore: extra version files'); git('push', 'origin', 'main');
        const cfg = config(); cfg.changelogType = 'github'; cfg.extraFiles = ['metadata.json', 'version.txt'];
        const expectedBase = git('rev-parse', 'HEAD');
        await run(cfg);
        expect(api.generateNotes).toHaveBeenCalledWith({tag: 'v1.0.1', target: expectedBase, previousTag: 'v1.0.0'});
        expect(reviewedNotes(prs[0].body)).toContain('Generated GitHub notes');
        git('fetch', '--no-tags', 'origin', `refs/heads/${branch}`);
        expect(git('show', 'FETCH_HEAD:CHANGELOG.md')).toContain('Generated GitHub notes');
        expect(JSON.parse(git('show', 'FETCH_HEAD:metadata.json'))).toEqual({version: '1.0.1', keep: 'untouched'});
        expect(git('show', 'FETCH_HEAD:version.txt')).toContain('version=1.0.1');
        expect(fs.readFileSync(path.join(dir, 'version.txt'), 'utf8')).toContain('version=1.0.0');
    });

    it('can skip changelog files while retaining reviewed release notes', async () => {
        const cfg = config(); cfg.skipChangelog = true;
        await run(cfg);
        git('fetch', '--no-tags', 'origin', `refs/heads/${branch}`);
        expect(git('ls-tree', '--name-only', 'FETCH_HEAD')).not.toContain('CHANGELOG.md');
        expect(reviewedNotes(prs[0].body)).toContain('released bug fix');
    });

    it('fails GitHub note generation before creating or pushing a release branch', async () => {
        const cfg = config(); cfg.changelogType = 'github';
        api.generateNotes.mockRejectedValueOnce(new Error('notes API failure'));
        await expect(run(cfg)).rejects.toThrow('notes API failure');
        expect(api.create).not.toHaveBeenCalled();
        expect(tip()).toBe('');
    });

    it('reuses the same PR and branch when a feature changes the planned version', async () => {
        await run();
        pushMain('feat: new feature');
        const result = await run();
        expect(result).toMatchObject({status: 'updated', number: 42, version: '1.1.0'});
        expect(prs).toHaveLength(1);
        expect(prs[0].head).toBe(branch);
        expect(api.create).toHaveBeenCalledTimes(1);
        expect(api.update).toHaveBeenCalledTimes(1);
        expect(prs[0].body).toContain('new feature');
        expect(git('tag')).toBe('v1.0.0');
    });

    it('starts the next cycle from the published version and preserves a feature bump', async () => {
        await run();
        git('fetch', '--no-tags', 'origin', `refs/heads/${branch}`);
        git('merge', '--no-ff', 'FETCH_HEAD', '-m', 'Merge release PR');
        git('tag', 'v1.0.1'); git('push', 'origin', 'main', '--tags');
        prs[0].merged = true; prs[0].state = 'closed'; prs[0].labels = ['autorelease: tagged'];
        pushMain('feat: next cycle feature');
        api.create.mockImplementationOnce(async content => {
            const pr = record(content, 43); prs.push(pr); return {number: 43, url: pr.url};
        });
        expect(await run()).toMatchObject({status: 'created', number: 43, version: '1.1.0'});
    });

    it('does not create a PR for a release-as version that is already tagged', async () => {
        const cfg = config(); cfg.releaseAs = '1.0.0';
        expect((await run(cfg)).status).toBe('unchanged');
        expect(api.create).not.toHaveBeenCalled();
        expect(tip()).toBe('');
    });

    it('does not rewrite an identical branch on repeated runs', async () => {
        await run();
        const sha = tip();
        await run();
        expect(tip()).toBe(sha);
        expect(prs).toHaveLength(1);
    });

    it('blocks a new PR while a merged pending release is awaiting publication', async () => {
        await run();
        prs[0].merged = true;
        prs[0].state = 'closed';
        pushMain('feat: later feature');
        expect((await run()).status).toBe('blocked');
        expect(api.create).toHaveBeenCalledTimes(1);
        expect(api.update).not.toHaveBeenCalled();
    });

    it('checks publication state when labeling is disabled', async () => {
        const cfg = config(); cfg.skipLabeling = true;
        await run(cfg);
        prs[0].merged = true; prs[0].state = 'closed';
        api.isPublished.mockResolvedValue(false);
        expect((await run(cfg)).status).toBe('blocked');
        expect(api.isPublished).toHaveBeenCalledWith('v1.0.1', false);
        expect(api.create).toHaveBeenCalledTimes(1);
    });

    it('uses actual publication state instead of stale labels after labeling is disabled', async () => {
        await run();
        git('fetch', '--no-tags', 'origin', `refs/heads/${branch}`);
        git('merge', '--no-ff', 'FETCH_HEAD', '-m', 'Merge release PR');
        git('tag', 'v1.0.1'); git('push', 'origin', 'main', '--tags');
        prs[0].merged = true; prs[0].state = 'closed';
        pushMain('feat: feature after publication');
        const cfg = config(); cfg.skipLabeling = true;
        expect((await run(cfg)).status).toBe('created');
        expect(api.isPublished).toHaveBeenCalledWith('v1.0.1', false);
    });

    it('recreates a closed PR without attaching labels to the old PR', async () => {
        await run();
        prs[0].state = 'closed';
        api.create.mockImplementationOnce(async content => {
            const pr = record(content, 43); prs.push(pr); return {number: 43, url: pr.url};
        });
        expect((await run()).number).toBe(43);
        expect(api.addLabels.mock.calls.at(-1)?.[0]).toBe(43);
    });

    it('honors a skip label on the open PR instead of searching commit text', async () => {
        await run();
        prs[0].labels.push('hold-release');
        const cfg = config(); cfg.pullRequest.skipLabel = 'hold-release';
        expect((await run(cfg)).status).toBe('blocked');
        expect(api.update).not.toHaveBeenCalled();
    });

    it('does not let matching commit text act as a PR skip label', async () => {
        pushMain('fix: hold-release text belongs in the changelog');
        const cfg = config(); cfg.pullRequest.skipLabel = 'hold-release';
        expect((await run(cfg)).status).toBe('created');
    });

    it('keeps working from the target branch even if a feature branch is checked out', async () => {
        git('checkout', '-b', 'feature');
        git('commit', '--allow-empty', '-m', 'feat: only on local feature branch');
        await run();
        expect(git('branch', '--show-current')).toBe('feature');
        expect(prs[0].body).not.toContain('only on local feature branch');
        expect(releaseVersion(prs[0].head, prs[0].body, 'main')).toBe('1.0.1');
    });

    it('preserves a local branch that happens to have the managed branch name', async () => {
        git('branch', branch);
        const before = git('rev-parse', branch);
        await run();
        expect(git('rev-parse', branch)).toBe(before);
    });

    it('refreshes a stale lockfile even when package.json already has the planned version', async () => {
        fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({version: '1.0.1'}));
        git('add', 'package.json'); git('commit', '-m', 'chore: set package version'); git('push', 'origin', 'main');
        await run();
        git('fetch', '--no-tags', 'origin', `refs/heads/${branch}`);
        expect(JSON.parse(git('show', 'FETCH_HEAD:package-lock.json')).version).toBe('1.0.1');
    });

    it('fails invalid lockfiles without a VERSION fallback or changing the checkout', async () => {
        fs.writeFileSync(path.join(dir, 'package-lock.json'), '{broken');
        git('add', 'package-lock.json'); git('commit', '-m', 'chore: bad lockfile fixture'); git('push', 'origin', 'main');
        const head = git('rev-parse', 'HEAD');
        await expect(run()).rejects.toThrow();
        expect(git('rev-parse', 'HEAD')).toBe(head);
        expect(fs.existsSync(path.join(dir, 'VERSION'))).toBe(false);
        expect(api.create).not.toHaveBeenCalled();
        expect(tip()).toBe('');
    });

    it('stops before creating a PR if an adapter silently fails to write the version', async () => {
        jest.spyOn(nodeAdapter, 'writeVersion').mockResolvedValueOnce(undefined);
        await expect(run()).rejects.toThrow('did not write the requested version');
        expect(api.create).not.toHaveBeenCalled();
        expect(tip()).toBe('');
    });

    it('honors commit-search-depth without making a decision from incomplete history', async () => {
        pushMain('feat!: important older or newer change');
        const cfg = config(); cfg.commitSearchDepth = 1;
        await expect(run(cfg)).rejects.toThrow('commit-search-depth exhausted');
        expect(api.create).not.toHaveBeenCalled();
        expect(tip()).toBe('');
    });

    it('reports unsupported fork mode before touching GitHub or branches', async () => {
        const cfg = config(); cfg.github.fork = true;
        await expect(run(cfg)).rejects.toThrow('github.fork is not supported');
        expect(api.list).not.toHaveBeenCalled();
        expect(tip()).toBe('');
    });

    it('recovers from PR creation failure without regenerating or retagging the branch', async () => {
        api.create.mockRejectedValueOnce(new Error('API unavailable'));
        await expect(run()).rejects.toThrow('API unavailable');
        const sha = tip();
        expect(sha).not.toBe('');
        await run();
        expect(tip()).toBe(sha);
        expect(git('tag')).toBe('v1.0.0');
    });

    it('protects unmanaged commits pushed to a release branch', async () => {
        await run();
        git('fetch', '--no-tags', 'origin', `refs/heads/${branch}`);
        const tree = git('rev-parse', 'FETCH_HEAD^{tree}');
        const sha = git('commit-tree', tree, '-p', tip(), '-m', 'fix: manually added work');
        git('push', 'origin', `${sha}:refs/heads/${branch}`);
        prs[0].headSha = sha;
        await expect(run()).rejects.toThrow('unmanaged commit');
        expect(tip()).toBe(sha);
    });

    it('uses a lease to protect a push racing with PR preparation', async () => {
        await run();
        git('fetch', '--no-tags', 'origin', `refs/heads/${branch}`);
        pushMain('feat: next feature');
        const originalWrite = nodeAdapter.writeVersion.bind(nodeAdapter);
        let concurrentSha = '';
        jest.spyOn(nodeAdapter, 'writeVersion').mockImplementationOnce(async (project, version) => {
            await originalWrite(project, version);
            const old = tip();
            concurrentSha = git('commit-tree', git('rev-parse', `${old}^{tree}`), '-p', old, '-m', 'fix: concurrent work');
            git('push', 'origin', `${concurrentSha}:refs/heads/${branch}`);
        });
        await expect(run()).rejects.toThrow();
        expect(tip()).toBe(concurrentSha);
        expect(api.update).not.toHaveBeenCalled();
    });

    it('updates an existing legacy version branch without forcing patch increments', async () => {
        await run();
        git('fetch', '--no-tags', 'origin', `refs/heads/${branch}`);
        const legacy = 'release/1.0.1';
        git('push', 'origin', `${tip()}:refs/heads/${legacy}`);
        git('push', 'origin', '--delete', branch);
        prs[0].head = legacy; prs[0].body = '';
        pushMain('feat: migrated feature');
        const result = await run();
        expect(result).toMatchObject({status: 'updated', number: 42, version: '1.1.0'});
        expect(releaseVersion(prs[0].head, prs[0].body, 'main')).toBe('1.1.0');
    });

    it('rejects duplicate open PRs rather than updating an arbitrary one', async () => {
        await run();
        prs.push({...prs[0], number: 43, head: 'release/1.0.1', body: ''});
        await expect(run()).rejects.toThrow('Multiple open release PRs');
    });

    it('previews without API, fetches, new branches, or version writes', async () => {
        const head = git('rev-parse', 'HEAD');
        expect((await runReleasePr(openGit(dir), api, config(), {...options(), dryRun: true})).status).toBe('preview');
        expect(api.list).not.toHaveBeenCalled();
        expect(tip()).toBe('');
        expect(git('rev-parse', 'HEAD')).toBe(head);
    });
});

describe('release metadata', () => {
    it('retains legacy versions and reads managed stable branches', () => {
        expect(releaseVersion('release/1.2.3', '', 'main')).toBe('1.2.3');
        expect(releaseVersion(releaseBranch('main'), releaseMarker('2.0.0-rc.1'), 'main')).toBe('2.0.0-rc.1');
    });
    it('rejects malformed records and metadata on an unrelated branch', () => {
        expect(releaseVersion(releaseBranch('main'), '<!-- release-my-work: invalid -->', 'main')).toBeNull();
        expect(releaseVersion('feature', releaseMarker('2.0.0'), 'main')).toBeNull();
        expect(releaseVersion(releaseBranch('other'), releaseMarker('2.0.0'), 'main')).toBeNull();
    });
});
