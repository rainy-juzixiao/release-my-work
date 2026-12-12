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
import {openGit} from '#@/git';
import {createClient, createPublishApi, resolveGitHubToken} from '#@/github';
import {defaultConfig} from '#@/config/index.js';
import {resolveConfig} from '#@/utils/resolve-config.js';
import {publishRelease} from '#@/release/publish.js';

export interface ReleasePublishOptions {
    ver?: string;
    pr?: number;
    token?: string;
    repo?: string;
    path?: string;
    base?: string;
    deleteBranch?: boolean;
    configPath?: string;
}

export async function releasePublishAction(options: ReleasePublishOptions): Promise<void> {
    try {
        const cfg = await resolveConfig(options.configPath) ?? defaultConfig;
        const repo = options.repo ?? process.env.GITHUB_REPOSITORY;
        if (repo === undefined || !/^[^\s/]+\/[^\s/]+$/.test(repo)) {
            throw new Error('--repo or GITHUB_REPOSITORY must be in owner/repo format');
        }
        const client = createClient(options.token);
        const [owner, repoName] = repo.split('/');
        const result = await publishRelease(
            openGit(options.path, resolveGitHubToken(options.token)),
            createPublishApi(client, owner, repoName), cfg,
            {repo, repoPath: options.path, base: options.base ?? 'main', version: options.ver,
                pullNumber: options.pr, deleteBranch: options.deleteBranch !== false},
        );
        console.log(chalk.green(`Published ${result.tag} at ${result.sha} from merged PR #${result.pullNumber}`));
        if (result.releaseUrl !== undefined) {
            console.log(chalk.green(`Release: ${result.releaseUrl}`));
        }
        if (result.branchDeleted) {
            console.log(chalk.dim('Deleted merged release branch.'));
        }
    } catch (err: unknown) {
        console.error(chalk.red('Error:'), err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
    }
}
