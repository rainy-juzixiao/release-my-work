import {DOMParser, XMLSerializer, type Element, type Document} from '@xmldom/xmldom';

function child(parent: Element, name: string): Element | undefined {
    const matches = Array.from(parent.childNodes).filter(node => node.nodeType === 1
        && (node as Element).localName === name && (node as Element).namespaceURI === parent.namespaceURI) as Element[];
    if (matches.length > 1) {
        throw new Error(`Duplicate Maven ${name} elements`);
    }
    return matches[0];
}

function mavenVersion(raw: string): {doc: Document; target: Element; value: string} {
    const doc = new DOMParser({onError: (_level, message) => { throw new Error(`Invalid pom.xml: ${message}`); }})
        .parseFromString(raw, 'application/xml');
    const project = doc.documentElement;
    if (project === null || project.localName !== 'project') {
        throw new Error('pom.xml must have a project root element');
    }
    const parent = child(project, 'parent');
    const initial = child(project, 'version') ?? (parent === undefined ? undefined : child(parent, 'version'));
    if (initial === undefined) {
        throw new Error('No project or inherited parent version found in pom.xml');
    }
    const properties = child(project, 'properties');
    let target: Element = initial;
    const seen = new Set<string>();
    for (;;) {
        if (Array.from(target.childNodes).some(node => node.nodeType === 1)) {
            throw new Error('Maven version must contain text, not nested elements');
        }
        const value: string = (target.textContent ?? '').trim();
        const reference = value.match(/^\$\{([^}]+)\}$/);
        if (reference === null) {
            if (value.includes('${')) {
                throw new Error('Composite Maven version expressions are not supported');
            }
            return {doc, target, value};
        }
        const key = reference[1];
        if (seen.has(key)) {
            throw new Error('Circular Maven version property reference');
        }
        seen.add(key);
        const property = properties === undefined ? undefined : child(properties, key);
        if (property === undefined) {
            throw new Error(`Maven version property ${key} is not defined in this pom.xml`);
        }
        target = property;
    }
}

export function readMavenVersion(raw: string): string {
    return mavenVersion(raw).value;
}

export function updateMavenVersion(raw: string, version: string): string {
    const {doc, target, value} = mavenVersion(raw);
    if (value === version) {
        return raw;
    }
    const texts = Array.from(target.childNodes).filter(node => node.nodeType === 3 || node.nodeType === 4);
    const first = texts.find(node => (node.nodeValue ?? '').trim() !== '');
    if (first === undefined) {
        target.appendChild(doc.createTextNode(version));
    } else {
        for (const node of texts) {
            if ((node.nodeValue ?? '').trim() === '') {
                continue;
            }
            const text = node.nodeValue ?? '';
            node.nodeValue = node === first ? `${text.match(/^\s*/)?.[0] ?? ''}${version}${text.match(/\s*$/)?.[0] ?? ''}` : '';
        }
    }
    let result = new XMLSerializer().serializeToString(doc);
    if (raw.includes('\r\n')) {
        result = result.replace(/\r?\n/g, '\r\n');
    }
    if (raw.startsWith('\uFEFF') && !result.startsWith('\uFEFF')) {
        result = `\uFEFF${result}`;
    }
    if (readMavenVersion(result) !== version) {
        throw new Error('Maven version update could not be verified');
    }
    return result;
}
