/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { parse } from 'node-html-parser';
import * as lsp from 'vscode-languageserver-protocol';
import { LsConfiguration } from '../config.js';
import { HrefKind, InternalHref, MdLinkDefinition, ReferenceLinkMap } from '../types/documentLink.js';
import { InMemoryDocument, tempDocVersion } from '../types/inMemoryDocument.js';
import { comparePosition, isBefore, isBeforeOrEqual, translatePosition } from '../types/position.js';
import { rangeContains } from '../types/range.js';
import { getDocUri, ITextDocument } from '../types/textDocument.js';
import { hasExternalScheme, removeNewUriExtIfNeeded } from '../util/mdLinks.js';
import { computeRelativePath, isSameResource } from '../util/path.js';
import { URI } from '../util/vscodeUri.js';
import { createAddDefinitionEdit } from './codeActions/extractLinkDef.js';
import { MdLinkProvider } from './documentLinks.js';

interface CopiedDefinition {
	readonly label: string;
	readonly before: string;
	readonly hrefText: string;
	readonly after: string;
	readonly internal?: InternalHref;
}

function copyDefinition(doc: ITextDocument, definition: MdLinkDefinition): CopiedDefinition {
	const { source, ref, href } = definition;
	const start = translatePosition(ref.range.start, { characterDelta: -1 });
	let before = doc.getText(lsp.Range.create(start, source.hrefRange.start));
	let after = doc.getText(lsp.Range.create(source.hrefRange.end, source.range.end));
	// Imported definitions are top-level. Strip only the source blockquote's
	// markers, not literal '>' characters inside the title.
	if (definition.container && source.range.start.line !== source.range.end.line) {
		const depth = doc.getText(lsp.Range.create(source.range.start, start)).split('>').length - 1;
		if (depth) {
			const markers = new RegExp(`\\n(?:[ \\t]*>[ \\t]?){${depth}}`, 'g');
			before = before.replace(markers, '\n');
			after = after.replace(markers, '\n');
		}
	}
	return { label: ref.text, before, hrefText: source.hrefText, after, internal: href.kind === HrefKind.Internal ? href : undefined };
}

export class MdUpdatePastedLinksProvider {

	readonly #config: LsConfiguration;
	readonly #linkProvider: MdLinkProvider;

	constructor(
		config: LsConfiguration,
		linkProvider: MdLinkProvider,
	) {
		this.#config = config;
		this.#linkProvider = linkProvider;
	}

	async prepareDocumentPaste(document: ITextDocument, _ranges: readonly lsp.Range[], token: lsp.CancellationToken): Promise<string> {
		const linkInfo = await this.#linkProvider.getLinks(document);
		if (token.isCancellationRequested) {
			return '';
		}

		return JSON.stringify({
			source: getDocUri(document).toString(),
			definitions: Array.from(linkInfo.definitions, def => copyDefinition(document, def)),
		});
	}

	async provideDocumentPasteEdits(
		targetDocument: ITextDocument,
		pastes: readonly lsp.TextEdit[],
		rawCopyMetadata: string,
		token: lsp.CancellationToken,
	): Promise<lsp.TextEdit[] | undefined> {
		const metadata = this.#parseMetadata(rawCopyMetadata);
		if (!metadata) {
			return;
		}

		// If pasting into same doc copied from, there's no need to rewrite anything
		if (isSameResource(getDocUri(targetDocument), metadata.source)) {
			return;
		}

		// Bail early if there's nothing that looks like it could be a link in the pasted text
		if (!pastes.some(p => p.newText.includes(']') || p.newText.includes('<'))) {
			return undefined;
		}

		const sortedPastes = Array.from(pastes).sort((a, b) => targetDocument.offsetAt(a.range.start) - targetDocument.offsetAt(b.range.start));

		// Find the links in the pasted text by applying the paste edits to an in-memory document.
		// Use `copySource` as the doc uri to make sure links are resolved in its context
		const editedDoc = new InMemoryDocument(metadata.source, targetDocument.getText(), tempDocVersion);
		editedDoc.replaceContents(editedDoc.previewEdits(sortedPastes));

		const allLinks = await this.#linkProvider.getLinksWithoutCaching(editedDoc, token);
		if (token.isCancellationRequested) {
			return;
		}

		const pastedRanges = this.#computedPastedRanges(sortedPastes, targetDocument, editedDoc);

		const targetDocUri = getDocUri(targetDocument);
		const newDefinitionsToAdd = new Set<CopiedDefinition>();
		const rewriteLinksEdits: lsp.TextEdit[] = [];
		for (const link of allLinks.links) {
			if (!pastedRanges.some(range => rangeContains(range, link.source.range))) {
				continue;
			}
			if (link.href.kind === HrefKind.Reference) {
				const original = metadata.definitions.lookup(link.href.ref);
				if (original && allLinks.definitions.lookup(link.href.ref)?.source.hrefText !== original.hrefText) {
					newDefinitionsToAdd.add(original);
				}
			} else if (link.href.kind === HrefKind.Internal) {
				const hrefText = editedDoc.getText(link.source.hrefRange);
				const newHrefText = this.#rebaseLink(metadata.source, targetDocUri, link.href, link.source.hrefText, hrefText);
				if (hrefText !== newHrefText) {
					rewriteLinksEdits.push(lsp.TextEdit.replace(link.source.hrefRange, newHrefText));
				}
			}
		}

		// If nothing was rewritten we can just use normal text paste
		if (!rewriteLinksEdits.length && !newDefinitionsToAdd.size) {
			return;
		}

		// Links are collected by kind, but paste offsets must be adjusted in document order.
		rewriteLinksEdits.sort((a, b) => comparePosition(a.range.start, b.range.start));

		// Generate a minimal set of edits for the pastes
		const outEdits: lsp.TextEdit[] = [];
		const finalDoc = new InMemoryDocument(editedDoc.$uri, editedDoc.previewEdits(rewriteLinksEdits));

		let offsetAdjustment = 0;
		for (let i = 0; i < pastedRanges.length; ++i) {
			const pasteRange = pastedRanges[i];
			const originalPaste = sortedPastes[i];

			// Adjust the range to account for the `rewriteLinksEdits`
			for (
				let edit: lsp.TextEdit | undefined;
				(edit = rewriteLinksEdits[0]) && isBefore(edit.range.start, pasteRange.start);
				rewriteLinksEdits.shift()
			) {
				offsetAdjustment += computeEditLengthChange(edit, editedDoc);
			}
			const startOffset = editedDoc.offsetAt(pasteRange.start) + offsetAdjustment;

			for (
				let edit: lsp.TextEdit | undefined;
				(edit = rewriteLinksEdits[0]) && isBeforeOrEqual(edit.range.end, pasteRange.end);
				rewriteLinksEdits.shift()
			) {
				offsetAdjustment += computeEditLengthChange(edit, editedDoc);
			}
			const endOffset = editedDoc.offsetAt(pasteRange.end) + offsetAdjustment;

			const range = lsp.Range.create(finalDoc.positionAt(startOffset), finalDoc.positionAt(endOffset));
			outEdits.push(lsp.TextEdit.replace(originalPaste.range, finalDoc.getText(range)));
		}

		// Add an edit that inserts new definitions
		if (newDefinitionsToAdd.size) {
			const targetLinks = await this.#linkProvider.getLinks(targetDocument);
			if (token.isCancellationRequested) {
				return;
			}
			const definitions = Array.from(newDefinitionsToAdd, def => {
				const href = def.internal
					? this.#rebaseLink(metadata.source, targetDocUri, def.internal, def.hrefText, def.hrefText)
					: def.hrefText;
				return def.before + href + def.after;
			});
			outEdits.push(createAddDefinitionEdit(targetDocument, Array.from(targetLinks.definitions), definitions));
		}

		return outEdits;
	}

	#rebaseLink(source: URI, target: URI, href: InternalHref, text: string, raw: string): string {
		if (text.startsWith('/') || href.path.scheme !== source.scheme || href.path.authority !== source.authority) {
			return raw;
		}
		const path = isSameResource(target, href.path)
			? ''
			: computeRelativePath(target, removeNewUriExtIfNeeded(this.#config, href, href.path));
		return path === undefined ? raw : rebaseHref(raw, text, path);
	}

	#parseMetadata(rawCopyMetadata: string) {
		try {
			const data: { source: string; definitions: CopiedDefinition[] } = JSON.parse(rawCopyMetadata);
			const definitions = new ReferenceLinkMap<CopiedDefinition>();
			for (const def of data.definitions) {
				const internal = def.internal && { ...def.internal, path: URI.revive(def.internal.path) };
				definitions.set(def.label, { ...def, internal });
			}
			return { source: URI.parse(data.source), definitions };
		} catch {
			return undefined;
		}
	}

	#computedPastedRanges(sortedPastes: readonly lsp.TextEdit[], targetDocument: ITextDocument, editedDoc: InMemoryDocument): lsp.Range[] {
		const pastedRanges: lsp.Range[] = [];

		let offsetAdjustment = 0;
		for (const paste of sortedPastes) {
			const originalStartOffset = targetDocument.offsetAt(paste.range.start);
			const originalEndOffset = targetDocument.offsetAt(paste.range.end);

			pastedRanges.push(lsp.Range.create(
				editedDoc.positionAt(originalStartOffset + offsetAdjustment),
				editedDoc.positionAt(originalStartOffset + offsetAdjustment + paste.newText.length)));

			offsetAdjustment += paste.newText.length - (originalEndOffset - originalStartOffset);
		}

		return pastedRanges;
	}
}

function rebaseHref(rawHref: string, href: string, newPath: string): string {
	// Find the unchanged suffix before URI decoding, so it retains its original spelling.
	const path = href.split(/[?#]/, 1)[0];
	const segmentStarts = [0];
	for (const separator of path.matchAll(/\/|%2f/gi)) {
		segmentStarts.push(separator.index + separator[0].length);
	}
	const original = URI.parse(`vscode-resource:${href}`).path.split('/');
	const rebased = newPath.split('/');
	let suffixStart = path.length;
	while (original.length && original.at(-1) === rebased.at(-1)) {
		original.pop();
		rebased.pop();
		suffixStart = segmentStarts[original.length];
	}

	// The ./ prefix prevents the URI serializer treating a leading "A:" as a drive letter.
	const uri = URI.from({ scheme: 'vscode-resource', path: './' + rebased.join('/') });
	const prefix = uri.toString().slice('vscode-resource:./'.length);
	const rawStart = rawHref === href ? suffixStart : getRawAttributeOffset(rawHref, suffixStart);
	const suffix = rawHref.slice(rawStart);
	if (!prefix && hasExternalScheme(href.slice(suffixStart))) {
		return './' + suffix;
	}
	return prefix + (prefix && suffixStart < path.length ? '/' : '') + suffix;
}

function getRawAttributeOffset(rawHref: string, offset: number): number {
	// The HTML parser decodes character references before we resolve the link.
	for (const entity of rawHref.matchAll(/&(?:#(?:\d+|x[\da-f]+)|[a-z][a-z\d]*);?/gi)) {
		if (entity.index >= offset) {
			break;
		}
		offset += entity[0].length - parse(entity[0]).text.length;
	}
	return offset;
}

function computeEditLengthChange(edit: lsp.TextEdit, editedDoc: InMemoryDocument) {
	return edit.newText.length - (editedDoc.offsetAt(edit.range.end) - editedDoc.offsetAt(edit.range.start));
}
