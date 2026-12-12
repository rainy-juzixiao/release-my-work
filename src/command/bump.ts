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
import {scanReleaseHistory, openGit} from '#@/git';
import {computeNextVersion, buildVersionCommitMessage, versionOptionsFromConfig} from '#@/version';
import {defaultConfig} from '#@/config/index.js';
import {resolveConfig} from '#@/utils/resolve-config.js';
import {getAdapter, writeProjectVersion} from '#@/project/index.js';
import {createClient, createReleasePrApi, parseGitHubRemote} from '#@/github';
import {buildNotes} from '#@/release/notes.js';
import {planReleaseFiles} from '#@/release/files.js';
import path from 'node:path';

export interface BumpOptions {
    configPath?: string;
    path?: string;
    dryRun?: boolean;
}

export async function bumpAction(options: BumpOptions): Promise<void> {
    try {
        let cfg = await resolveConfig(options.configPath);

        if (cfg != null) {
            console.log(`Successfully loaded config: ${options.configPath}`);
        } else {
            console.log(chalk.yellow('Warning: use default config'));
            cfg = defaultConfig;
        }

        const result = await scanReleaseHistory({repoPath: options.path}, cfg.commitSearchDepth);

        if (result.latestTag === undefined || result.latestTag === null || result.latestTag === '') {
            console.log(chalk.yellow('No semver tag found — treating as initial release.'));
        }

        // Build version options from config
        const versionOpts = versionOptionsFromConfig(cfg);

        const next = computeNextVersion(result.latestTag, result.commits, versionOpts);

        if (next === undefined || next === null) {
            console.log(chalk.dim('\nNo conventional commits found that warrant a version bump.'));
            console.log(chalk.dim('Tip: use "feat:", "fix:", or include "BREAKING CHANGE" in commit messages.\n'));
            return;
        }

        const from = result.latestTag !== undefined && result.latestTag !== null && result.latestTag !== ''
            ? result.latestTag
            : 'initial';
        console.log(chalk.bold(`${from} → ${chalk.green(next.newVersion)} (${next.bump})\n`));

        for (const c of next.commits) {
            const scope = c.scope !== undefined && c.scope !== null && c.scope !== ''
                ? chalk.dim(`(${c.scope})`)
                : '';
            const breaking = c.breaking ? chalk.red.bold('!') : '';
            console.log(`  ${chalk.dim(c.hash.slice(0, 7))} ${c.type}${scope}${breaking}: ${c.description}`);
        }
        console.log();

        const git = openGit(options.path);
        const repoPath = path.resolve(options.path ?? process.cwd());
        const remotes = await git.getRemotes(true);
        const origin = remotes.find(remote => remote.name === 'origin');
        let repository: {owner: string; repo: string} | undefined;
        if (origin !== undefined) {
            try {
                repository = parseGitHubRemote(origin.refs.fetch);
            } catch {
                // Local remotes can still use the default offline notes builder.
            }
        }
        const notesApi = cfg.changelogType === 'github' && options.dryRun !== true && repository !== undefined
            ? createReleasePrApi(createClient(), repository.owner, repository.repo) : undefined;
        const tagName = cfg.includeVInTag ? `v${next.newVersion}` : next.newVersion;
        const notes = await buildNotes(next.commits, cfg, {version: next.newVersion, tag: tagName,
            target: (await git.revparse(['HEAD'])).trim(), previousTag: result.latestTag,
            repo: repository === undefined ? undefined : `${repository.owner}/${repository.repo}`, preview: options.dryRun}, notesApi);
        if (options.dryRun === undefined || options.dryRun === null || !options.dryRun) {

            // Use the project adapter to determine which files to stage
            // (e.g. package.json for Node, Cargo.toml for Rust, etc.)
            const adapter = getAdapter(cfg.releaseType);
            const originalVersionFiles = await adapter.getVersionFiles(repoPath);
            if (originalVersionFiles.length === 0) {
                throw new Error('Project adapter did not provide version files');
            }
            const artifacts = await planReleaseFiles(repoPath, git, cfg, next.newVersion, notes, originalVersionFiles);
            await writeProjectVersion(adapter, repoPath, next.newVersion);
            await artifacts.apply();
            const versionFiles = await adapter.getVersionFiles(repoPath);

            // Also stage any extra files the user configured
            const stageFiles = [...versionFiles, ...artifacts.files];

            // Deduplicate
            const uniqueFiles = [...new Set(stageFiles)];

            if (uniqueFiles.length > 0) {
                await git.add(uniqueFiles);
            }

            // Build commit message, optionally appending Signed-off-by trailer
            let msg = buildVersionCommitMessage(next.newVersion, next.bump);
            if (cfg.github.signoff !== '') {
                msg += `\n\nSigned-off-by: ${cfg.github.signoff}`;
            }
            await git.raw(['commit', '--only', '-m', msg, '--', ...uniqueFiles]);

            // Use cfg.includeVInTag to control the 'v' prefix
            await git.addTag(tagName);

            console.log(chalk.green(`Committed and tagged ${tagName}\n`));
        } else {
            console.log(chalk.dim('(dry-run — no changes made)\n'));
        }
    } catch (err: unknown) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        console.error(chalk.red('Error:'), errorMessage);
        process.exit(1);
    }
}
