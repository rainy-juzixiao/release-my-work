import {execFileSync} from 'node:child_process';
import path from 'node:path';

// Exercise the real ESM Octokit client with in-memory fetch, never live credentials.
function run(script: string): void {
    execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
        import assert from 'node:assert/strict';
        import {createClient, resolveGitHubToken} from './src/github.ts';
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
});
