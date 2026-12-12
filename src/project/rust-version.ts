import {parse} from 'smol-toml';

function versionLocation(raw: string): {section: string; value: string} {
    const doc = parse(raw) as Record<string, unknown>;
    const pkg = doc.package as Record<string, unknown> | undefined;
    if (typeof pkg?.version === 'string') {
        return {section: 'package', value: pkg.version};
    }
    const workspace = doc.workspace as Record<string, unknown> | undefined;
    const shared = workspace?.package as Record<string, unknown> | undefined;
    const inherited = pkg?.version as {workspace?: boolean} | undefined;
    if (typeof shared?.version === 'string' && (pkg === undefined || inherited?.workspace === true)) {
        return {section: 'workspace.package', value: shared.version};
    }
    throw new Error('No local Cargo package version or workspace.package version found');
}

/** Track multiline TOML strings so their contents cannot be mistaken for tables. */
function stringState(line: string, active: string | undefined): string | undefined {
    for (let index = 0; index < line.length; index++) {
        if (active !== undefined) {
            if (active === '"""' && line[index] === '\\') {
                index++;
            } else if (line.startsWith(active, index)) {
                index += 2;
                active = undefined;
            }
        } else if (line[index] === '#') {
            break;
        } else if (line.startsWith('"""', index) || line.startsWith("'''", index)) {
            active = line.slice(index, index + 3);
            index += 2;
        } else if (line[index] === '"' || line[index] === "'") {
            const quote = line[index];
            for (index++; index < line.length; index++) {
                if (quote === '"' && line[index] === '\\') {
                    index++;
                } else if (line[index] === quote) {
                    break;
                }
            }
        }
    }
    return active;
}

export function readRustVersion(raw: string): string {
    return versionLocation(raw).value;
}

export function updateRustVersion(raw: string, version: string): string {
    const location = versionLocation(raw);
    if (location.value === version) {
        return raw;
    }
    let section = '';
    let multiline: string | undefined;
    let updated = false;
    const lines = raw.split('\n').map(line => {
        if (multiline === undefined) {
            const header = line.match(/^\s*\[\s*(.*?)\s*\]\s*(?:#.*)?\r?$/);
            if (header !== null) {
                section = header[1].replace(/[\s"']/g, '');
            } else if (section === location.section && !updated) {
                const field = line.match(/^(\s*(?:version|"version"|'version')\s*=\s*)("(?:[^"\\]|\\.)*"|'[^']*')/);
                if (field !== null) {
                    line = `${field[1]}${field[2][0]}${version}${field[2][0]}${line.slice(field[0].length)}`;
                    updated = true;
                }
            }
        }
        multiline = stringState(line, multiline);
        return line;
    });
    if (!updated) {
        throw new Error(`Cannot locate a quoted version field in [${location.section}]; unsupported Cargo layout`);
    }
    const result = lines.join('\n');
    if (readRustVersion(result) !== version) {
        throw new Error('Cargo version update could not be verified');
    }
    return result;
}
