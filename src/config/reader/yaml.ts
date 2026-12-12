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
import * as fs from 'node:fs';
import * as yaml from 'js-yaml';

import {normalizeConfig} from '../normalize.js';
import type {ReleaseConfig} from '../definitions.js';

/**
 * Load a YAML configuration file and merge it with the built-in defaults.
 *
 * Both kebab-case keys (matching `config.yaml`) and camelCase keys are
 * accepted. User-defined keys inside release-label are preserved.
 *
 * @param yamlPath  Path to the YAML file on disk.
 * @returns A complete `ReleaseConfig` with YAML overrides applied.
 */
export function loadConfigFromYaml(yamlPath: string): ReleaseConfig {
    try {
        const fileContent = fs.readFileSync(yamlPath, 'utf-8');

        return normalizeConfig(yaml.load(fileContent));
    } catch (error: unknown) {
        console.error(`Error loading YAML config from ${yamlPath}`);
        throw error;
    }
}
