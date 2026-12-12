import {execFileSync} from 'node:child_process';
import path from 'node:path';

// Exercise the real ESM Octokit client with in-memory fetch, never live credentials.
function run(script: string): void {
    execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
        import assert from 'node:assert/strict';
        import {createClient, createPublishApi, createReleasePrApi, resolveGitHubToken} from './src/github.ts';
        ${script}
    `], {
        cwd: path.resolve(__dirname, '..'),
        env: {...process.env, GH_TOKEN: '', GITHUB_TOKEN: ''},
        stdio: ['ignore', 'pipe', 'pipe'],
    });
}

describe('GitHub authentication', () => {
    it('uses explicit token, then GH_TOKEN, then GITHUB_TOKEN', () => run(`
        process.env.GH_TOKEN = ' gh-token ';
        process.env.GITHUB_TOKEN = 'github-token';
        assert.equal(resolveGitHubToken(' explicit-token '), 'explicit-token');
        assert.equal(resolveGitHubToken(), 'gh-token');
        process.env.GH_TOKEN = '  ';
        assert.equal(resolveGitHubToken(''), 'github-token');
    `));

    it('reports missing credentials before requesting GitHub', () => run(`
        assert.equal(resolveGitHubToken(), undefined);
        assert.throws(() => createClient(), /GitHub token is required/);
    `));

    it('identifies a rejected token source without leaking it or trying a fallback', () => run(`
        process.env.GH_TOKEN = 'rejected-test-secret';
        process.env.GITHUB_TOKEN = 'fallback-test-secret';
        let calls = 0;
        const fetch = async () => {
            calls++;
            return new Response(JSON.stringify({message: 'Bad credentials'}), {
                status: 401, headers: {'content-type': 'application/json'},
            });
        };
        const error = await createClient().request('GET /repos/example/fixture/pulls', {request: {fetch}})
            .then(() => assert.fail('Expected authentication failure'), error => error);
        assert.match(error.message, /token source: GH_TOKEN/);
        assert.equal(calls, 1);
        assert.ok(!error.message.includes('rejected-test-secret'));
        assert.ok(!error.message.includes('fallback-test-secret'));
    `));

    it('keeps permission failures distinct from invalid credentials', () => run(`
        const fetch = async () => new Response(JSON.stringify({message: 'Resource not accessible'}), {
            status: 403, headers: {'content-type': 'application/json'},
        });
        await assert.rejects(createClient('test-secret').request('GET /repos/example/fixture/pulls',
            {request: {fetch}}), error => error.status === 403);
    `));

    it('finds an existing draft when a release-by-tag lookup returns 404', () => run(`
        const client = createClient('test-secret');
        const calls = [];
        client.hook.wrap('request', async (request, options) => {
            calls.push(options.url);
            if (options.url.includes('/releases/tags/')) {
                throw Object.assign(new Error('not found'), {status: 404});
            }
            return {status: 200, headers: {}, url: 'https://api.github.com/repos/example/fixture/releases',
                data: [{tag_name: 'v1.1.0', html_url: 'https://example.test/draft', draft: true}]};
        });
        const api = createPublishApi(client, 'example', 'fixture');
        assert.deepEqual(await api.getRelease('v1.1.0'), {url: 'https://example.test/draft'});
        assert.equal(calls.length, 2);
    `));

    it('does not treat Release lookup permission errors as missing releases', () => run(`
        const client = createClient('test-secret');
        let calls = 0;
        client.hook.wrap('request', async () => {
            calls++;
            throw Object.assign(new Error('forbidden'), {status: 403});
        });
        const api = createPublishApi(client, 'example', 'fixture');
        await assert.rejects(api.getRelease('v1.1.0'), error => error.status === 403);
        assert.equal(calls, 1);
    `));

    it.each([true, false])('uses the GraphQL draft transition when draft changes to %s', draft => run(`
        const client = createClient('test-secret');
        const calls = [];
        client.hook.wrap('request', async (request, options) => {
            calls.push(options);
            const data = options.url === '/graphql' ? {data: {}} : {
                number: 42, node_id: 'PR_test', html_url: 'https://example.test/pull/42', draft: ${!draft},
            };
            return {status: 200, headers: {}, url: 'https://api.github.com/test', data};
        });
        const api = createReleasePrApi(client, 'example', 'fixture');
        await api.update(42, {head: 'release-my-work--branches--main', base: 'main',
            title: 'chore(release): 1.1.0', body: 'Updated notes', draft: ${draft}});
        const graphql = calls.find(call => call.url === '/graphql');
        assert.ok(graphql);
        assert.ok(graphql.query.includes('${draft ? 'convertPullRequestToDraft' : 'markPullRequestReadyForReview'}'));
        const rest = calls.find(call => call.url !== '/graphql');
        assert.equal(rest.draft, undefined);
    `));

    it.each(['createPublishApi', 'createReleasePrApi'])('%s sends the correct release notes boundaries', factory => run(`
        const client = createClient('test-secret');
        let captured;
        client.hook.wrap('request', async (request, options) => {
            captured = options;
            return {status: 200, headers: {}, url: 'https://api.github.com/test', data: {body: 'Generated notes'}};
        });
        const notes = await ${factory}(client, 'example', 'fixture').generateNotes({
            tag: 'v2.0.0', target: 'abc123', previousTag: 'v1.0.0',
        });
        assert.equal(notes, 'Generated notes');
        assert.equal(captured.tag_name, 'v2.0.0');
        assert.equal(captured.target_commitish, 'abc123');
        assert.equal(captured.previous_tag_name, 'v1.0.0');
    `));
});
