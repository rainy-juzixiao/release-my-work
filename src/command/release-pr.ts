/**
 * MIT License
 *
 * Copyright (c) 2026 rainy-juzixiao
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import chalk from 'chalk';
import path from 'node:path';
import {openGit} from '#@/git';
import {createClient, createReleasePrApi, parseGitHubRemote, resolveGitHubToken} from '#@/github';
import {defaultConfig} from '#@/config/index.js';
import {resolveConfig} from '#@/utils/resolve-config.js';
import {runReleasePr, type ReleasePrApi} from '#@/release/pull-request.js';

export interface ReleasePrOptions {
    token?: string;
    configPath?: string;
    path?: string;
    owner?: string;
    repo?: string;
    base?: string;
    dryRun?: boolean;
}

export async function releasePrAction(options: ReleasePrOptions): Promise<void> {
    try {
        const cfg = await resolveConfig(options.configPath) ?? defaultConfig;
        const repoPath = path.resolve(options.path ?? process.cwd());
        const git = openGit(repoPath, resolveGitHubToken(options.token));
        let owner = options.owner;
        let repo = options.repo;
        if (owner === undefined || owner === '' || repo === undefined || repo === '') {
            const remotes = await git.getRemotes(true);
            const origin = remotes.find(remote => remote.name === 'origin');
            if (origin !== undefined) {
                const parsed = parseGitHubRemote(origin.refs.push !== '' ? origin.refs.push : origin.refs.fetch);
                owner ??= parsed.owner;
                repo ??= parsed.repo;
                if (owner === '') {
                    owner = parsed.owner;
                }
                if (repo === '') {
                    repo = parsed.repo;
                }
            } else if (options.dryRun !== true) {
                throw new Error('No git remote "origin" found');
            }
        }
        let api: ReleasePrApi;
        if (options.dryRun === true) {
            const unused = async (): Promise<never> => { throw new Error('Dry-run must not call GitHub'); };
            api = {list: unused, create: unused, update: unused, addLabels: unused, isPublished: unused, generateNotes: unused};
        } else {
            if (owner === undefined || repo === undefined) {
                throw new Error('GitHub owner and repository are required');
            }
            api = createReleasePrApi(createClient(options.token), owner, repo);
        }
        const result = await runReleasePr(git, api, cfg, {repo: `${owner ?? 'preview'}/${repo ?? 'preview'}`,
            repoPath, base: options.base ?? 'main', dryRun: options.dryRun, token: resolveGitHubToken(options.token)});
        console.log(result.message);
        if (result.content !== undefined) {
            console.log(`Branch: ${result.content.head}`);
            console.log(`Title: ${result.content.title}`);
            console.log(result.content.body);
        }
        if (result.url !== undefined) {
            console.log(`Pull Request: ${result.url}`);
        }
    } catch (err: unknown) {
        console.error(chalk.red('Error:'), err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
    }
}
