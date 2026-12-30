/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import * as l10n from '@vscode/l10n';
import * as path from 'node:path';
import * as lsp from 'vscode-languageserver-protocol';
import { LsConfiguration, defaultMarkdownFileExtension } from '../config.js';
import { ILogger, LogLevel } from '../logging.js';
import { IMdParser } from '../parser.js';
import { ISlugifier } from '../slugify.js';
import { MdTableOfContentsProvider, TableOfContents, TocEntry } from '../tableOfContents.js';
import { HrefKind, InternalHref, MdLink, MdLinkKind, MdLinkSource } from '../types/documentLink.js';
import { InMemoryDocument, tempDocVersion } from '../types/inMemoryDocument.js';
import { arePositionsEqual, translatePosition } from '../types/position.js';
import { rangeContains, rangeIntersects } from '../types/range.js';
import { ITextDocument, getDocUri, getLine } from '../types/textDocument.js';
import { WorkspaceEditBuilder } from '../util/editBuilder.js';
import { escapeHtmlAttribute } from '../util/mdBuilder.js';
import { escapeForAngleBracketLink, hasExternalScheme, needsAngleBracketLink, resolveInternalDocumentLink } from '../util/mdLinks.js';
import { computeRelativePath } from '../util/path.js';
import { tryDecodeUri } from '../util/uri.js';
import { URI, Utils } from '../util/vscodeUri.js';
import { IWorkspace, statLinkToMarkdownFile } from '../workspace.js';
import { MdHeaderReference, MdHtmlIdReference, MdLinkReference, MdReference, MdReferenceKind, MdReferencesProvider } from './references.js';

export interface MdReferencesResponse {
	readonly references: readonly MdReference[];
	readonly triggerRef: MdReference;
}

/**
 * Error thrown when rename is not supported performed at the requested location.
 */
export class RenameNotSupportedAtLocationError extends Error {
	constructor() {
		super(l10n.t('Renaming is not supported here. Try renaming a header or link.'));
	}
}

export class MdRenameProvider {

	#cachedRefs?: {
		readonly resource: URI;
		readonly version: number;
		readonly position: lsp.Position;
		readonly triggerRef: MdReference;
		readonly references: MdReference[];
	} | undefined;

	readonly #configuration: LsConfiguration;
	readonly #workspace: IWorkspace;
	readonly #parser: IMdParser;
	readonly #referencesProvider: MdReferencesProvider;
	readonly #tableOfContentProvider: MdTableOfContentsProvider;
	readonly #slugifier: ISlugifier;
	readonly #logger: ILogger;

	public constructor(
		configuration: LsConfiguration,
		workspace: IWorkspace,
		parser: IMdParser,
		referencesProvider: MdReferencesProvider,
		tableOfContentProvider: MdTableOfContentsProvider,
		slugifier: ISlugifier,
		logger: ILogger,
	) {
		this.#configuration = configuration;
		this.#workspace = workspace;
		this.#parser = parser;
		this.#referencesProvider = referencesProvider;
		this.#tableOfContentProvider = tableOfContentProvider;
		this.#slugifier = slugifier;
		this.#logger = logger;
	}

	public async prepareRename(document: ITextDocument, position: lsp.Position, token: lsp.CancellationToken): Promise<undefined | { range: lsp.Range; placeholder: string }> {
		this.#logger.log(LogLevel.Debug, 'RenameProvider.prepareRename', { document: document.uri, version: document.version });

		const allRefsInfo = await this.#getAllReferences(document, position, token);
		if (token.isCancellationRequested) {
			return undefined;
		}

		if (!allRefsInfo || !allRefsInfo.references.length) {
			throw new RenameNotSupportedAtLocationError();
		}

		const triggerRef = allRefsInfo.triggerRef;
		switch (triggerRef.kind) {
			case MdReferenceKind.Header: {
				// VS Code rejects a rename location with an empty placeholder.
				return { range: triggerRef.header.idDeclarationLocation.range, placeholder: triggerRef.header.text || l10n.t('Untitled heading') };
			}
			case MdReferenceKind.HtmlId: {
				return { range: triggerRef.htmlId.declarationLocation.range, placeholder: triggerRef.htmlId.text };
			}
			case MdReferenceKind.Link: {
				if (triggerRef.link.kind === MdLinkKind.Definition) {
					// We may have been triggered on the ref or the definition itself
					if (rangeContains(triggerRef.link.ref.range, position)) {
						return { range: triggerRef.link.ref.range, placeholder: triggerRef.link.ref.text };
					}
				}

				const source = triggerRef.link.source;
				if (triggerRef.link.href.kind === HrefKind.External) {
					return { range: source.hrefRange, placeholder: source.hrefText };
				}

				// See if we are renaming the fragment or the path
				const { hrefFragmentRange } = source;
				if (hrefFragmentRange && rangeContains(hrefFragmentRange, position)) {
					const headerDeclaration = this.#findHeaderDeclaration(allRefsInfo.references);
					if (headerDeclaration) {
						return { range: hrefFragmentRange, placeholder: headerDeclaration.header.text || l10n.t('Untitled heading') };
					}
					const htmlIdDeclaration = this.#findHtmlIdDeclaration(allRefsInfo.references);
					if (htmlIdDeclaration) {
						return { range: hrefFragmentRange, placeholder: htmlIdDeclaration.htmlId.text };
					}
					return { range: hrefFragmentRange, placeholder: document.getText(hrefFragmentRange) };
				}

				const path = source.htmlAttribute ? source.hrefText.split('#', 1)[0] : source.hrefPathText;
				return { range: source.hrefPathRange, placeholder: tryDecodeUri(path) };
			}
		}
	}

	#findHeaderDeclaration(references: readonly MdReference[]): MdHeaderReference | undefined {
		return references.find(ref => ref.isDefinition && ref.kind === MdReferenceKind.Header) as MdHeaderReference | undefined;
	}

	#findHtmlIdDeclaration(references: readonly MdReference[]): MdHtmlIdReference | undefined {
		return references.find(ref => ref.isDefinition && ref.kind === MdReferenceKind.HtmlId) as MdHtmlIdReference | undefined;
	}

	public async provideRenameEdits(document: ITextDocument, position: lsp.Position, newName: string, token: lsp.CancellationToken): Promise<lsp.WorkspaceEdit | undefined> {
		this.#logger.log(LogLevel.Debug, 'RenameProvider.provideRenameEdits', { document: document.uri, version: document.version });

		const allRefsInfo = await this.#getAllReferences(document, position, token);
		if (token.isCancellationRequested || !allRefsInfo || !allRefsInfo.references.length) {
			return undefined;
		}

		const triggerRef = allRefsInfo.triggerRef;

		if (triggerRef.kind === MdReferenceKind.Link && (
			(triggerRef.link.kind === MdLinkKind.Definition && rangeContains(triggerRef.link.ref.range, position)) || triggerRef.link.href.kind === HrefKind.Reference
		)) {
			return this.#renameReferenceLinks(document, allRefsInfo, newName, token);
		} else if (triggerRef.kind === MdReferenceKind.Link && triggerRef.link.href.kind === HrefKind.External) {
			return this.#renameExternalLink(allRefsInfo, newName);
		} else if (triggerRef.kind === MdReferenceKind.Header || triggerRef.kind === MdReferenceKind.HtmlId || (triggerRef.kind === MdReferenceKind.Link && triggerRef.link.source.hrefFragmentRange && rangeContains(triggerRef.link.source.hrefFragmentRange, position) && (triggerRef.link.kind === MdLinkKind.Definition || triggerRef.link.kind === MdLinkKind.Link && triggerRef.link.href.kind === HrefKind.Internal))) {
			return this.#renameFragment(allRefsInfo, newName, token);
		} else if (triggerRef.kind === MdReferenceKind.Link && !(triggerRef.link.source.hrefFragmentRange && rangeContains(triggerRef.link.source.hrefFragmentRange, position)) && (triggerRef.link.kind === MdLinkKind.Link || triggerRef.link.kind === MdLinkKind.Definition) && triggerRef.link.href.kind === HrefKind.Internal) {
			return this.#renameFilePath(triggerRef.link.source.resource, triggerRef.link.href, allRefsInfo, newName, token);
		}

		return undefined;
	}

	async #renameFilePath(triggerDocument: URI, triggerHref: InternalHref, allRefsInfo: MdReferencesResponse, newName: string, token: lsp.CancellationToken): Promise<lsp.WorkspaceEdit> {
		const builder = new WorkspaceEditBuilder();

		const targetUri = await statLinkToMarkdownFile(this.#configuration, this.#workspace, triggerHref.path) ?? triggerHref.path;
		if (token.isCancellationRequested) {
			return builder.getEdit();
		}

		const rawNewFilePath = resolveInternalDocumentLink(triggerDocument, newName, this.#workspace);
		if (!rawNewFilePath) {
			return builder.getEdit();
		}

		let resolvedNewFilePath = rawNewFilePath.resource;
		if (!Utils.extname(resolvedNewFilePath)) {
			// If the newly entered path doesn't have a file extension but the original link did
			// tack on a .md file extension
			if (Utils.extname(targetUri)) {
				resolvedNewFilePath = resolvedNewFilePath.with({
					path: resolvedNewFilePath.path + '.' + (this.#configuration.markdownFileExtensions[0] ?? defaultMarkdownFileExtension)
				});
			}
		}

		// First rename the file
		if (await this.#workspace.stat(targetUri)) {
			builder.renameFile(targetUri, resolvedNewFilePath);
		}

		// Then update all refs to it
		for (const ref of allRefsInfo.references) {
			if (ref.kind === MdReferenceKind.Link) {
				const { range, newText } = this.#getLinkRenameEdit(ref, rawNewFilePath, newName);
				builder.replace(ref.link.source.resource, range, newText);
			}
		}

		return builder.getEdit();
	}

	#getLinkRenameEdit(ref: MdLinkReference, rawNewFilePath: { resource: URI; linkFragment: string; }, newName: string): lsp.TextEdit {
		// Try to preserve style of existing links
		const newLinkText = getLinkRenameText(this.#workspace, ref.link.source, rawNewFilePath.resource, newName.startsWith('./') || newName.startsWith('.\\'));

		return getLinkRenameEdit(ref.link, newLinkText ?? newName);
	}

	async #renameFragment(allRefsInfo: MdReferencesResponse, newHeaderText: string, token: lsp.CancellationToken): Promise<lsp.WorkspaceEdit | undefined> {
		const existingHeader = this.#findHeaderDeclaration(allRefsInfo.references);
		if (existingHeader) {
			const doc = await this.#workspace.openMarkdownDocument(URI.parse(existingHeader.location.uri));
			if (token.isCancellationRequested) {
				return;
			}

			if (!doc) {
				this.#logger.log(LogLevel.Debug, 'RenameProvider: cannot open heading document', { document: existingHeader.location.uri });
				return;
			}

			const range = existingHeader.header.idDeclarationLocation.range;
			let replacement = newHeaderText;
			if (arePositionsEqual(range.start, range.end)) {
				// Keep an inserted title separate from opening and closing hashes.
				const line = getLine(doc, range.start.line);
				if (line[range.start.character - 1] === '#') {
					replacement = ' ' + replacement;
				}
				if (line[range.end.character] === '#') {
					replacement += ' ';
				}
			}

			return this.#editWithUpdatedAnchors(doc, [lsp.TextEdit.replace(range, replacement)], token, allRefsInfo.references);
		}

		const builder = new WorkspaceEditBuilder();
		const newSlug = this.#slugifier.fromHeading(newHeaderText);
		for (const ref of allRefsInfo.references) {
			if (ref.kind === MdReferenceKind.HtmlId) {
				builder.replace(URI.parse(ref.location.uri), ref.htmlId.declarationLocation.range, newSlug.value);
			} else if (ref.kind === MdReferenceKind.Link) {
				this.#replaceFragment(builder, ref, !ref.link.source.hrefFragmentRange || ref.link.href.kind === HrefKind.External ? newHeaderText : newSlug.value);
			}
		}
		return builder.getEdit();
	}

	async #editWithUpdatedAnchors(doc: ITextDocument, edits: lsp.TextEdit[], token: lsp.CancellationToken, headingRefs?: readonly MdReference[]): Promise<lsp.WorkspaceEdit | undefined> {
		const builder = new WorkspaceEditBuilder();
		const uri = getDocUri(doc);
		const title = headingRefs ? edits[0].range : undefined;
		const changes = await this.#getHeadingChanges(doc, edits, title, token);
		if (!changes) {
			return;
		}

		const updateLinks = (refs: readonly MdReference[], slug: string) => {
			for (const ref of refs) {
				if (ref.kind !== MdReferenceKind.Link) {
					continue;
				}
				// The title edit already removes links embedded in it.
				const fragment = ref.link.source.hrefFragmentRange ?? ref.location.range;
				if (title && ref.location.uri === doc.uri && rangeIntersects(title, fragment)) {
					continue;
				}
				if (!slug) {
					this.#logger.log(LogLevel.Debug, 'RenameProvider: rename would remove a linked anchor', { document: doc.uri });
					return false;
				}
				this.#replaceFragment(builder, ref, slug);
			}
			return true;
		};

		if (changes.shifted.size) {
			const links = await this.#referencesProvider.getLinksToAnchors(doc, [...changes.shifted.keys()], token);
			if (token.isCancellationRequested) {
				return;
			}
			for (const [anchor, slug] of changes.shifted) {
				if (!updateLinks(links.get(anchor) ?? [], slug)) {
					return;
				}
			}
		}
		for (const edit of edits) {
			builder.replace(uri, edit.range, edit.newText);
		}
		if (headingRefs && changes.renamedSlug !== undefined && !updateLinks(headingRefs, changes.renamedSlug)) {
			return;
		}
		return builder.getEdit();
	}

	async #getHeadingChanges(doc: ITextDocument, edits: lsp.TextEdit[], title: lsp.Range | undefined, token: lsp.CancellationToken) {
		const oldToc = await this.#tableOfContentProvider.getForDocument(doc, { includeHtmlIds: !!title });
		if (token.isCancellationRequested) {
			return;
		}
		const shifted = new Map<TocEntry, string>();
		let renamedSlug: string | undefined;
		if (!oldToc.headers.length) {
			return { shifted, renamedSlug };
		}

		// A renamed definition can also resolve other labels and change a heading's visible text.
		const editedDoc = new InMemoryDocument(getDocUri(doc), doc.getText(), tempDocVersion);
		editedDoc.replaceContents(editedDoc.previewEdits(edits));
		const checkIds = !!title && oldToc.entries.length > oldToc.headers.length;
		const newToc = await TableOfContents.create(this.#parser, editedDoc, token, { includeHtmlIds: checkIds });
		if (token.isCancellationRequested) {
			return;
		}

		if (checkIds) {
			// Treat removed or shadowed ids like empty heading slugs: only surviving links prevent the edit.
			const remaining = new Set(newToc.entries.filter(entry => entry.kind === 'html-id').map(id => id.slug.value));
			for (const entry of oldToc.entries) {
				if (entry.kind === 'html-id' && !remaining.has(entry.slug.value)) {
					shifted.set(entry, '');
				}
			}
		}

		// Walk the headings in source order. Multiple reference edits can each move later lines.
		const lineEdits = edits.filter(edit => edit.range.start.line !== edit.range.end.line || /[\r\n]/.test(edit.newText))
			.sort((a, b) => a.range.end.line - b.range.end.line);
		let editIndex = 0;
		let lineDelta = 0;
		const mapLine = (line: number) => {
			while (editIndex < lineEdits.length && lineEdits[editIndex].range.end.line < line) {
				const { range, newText } = lineEdits[editIndex++];
				lineDelta += (newText.match(/\r\n|\r|\n/g)?.length ?? 0) - (range.end.line - range.start.line);
			}
			return line + lineDelta;
		};

		const newHeaders = new Map(newToc.headers.map(entry => [entry.declarationLocation.range.start.line, entry]));
		for (const header of oldToc.headers) {
			const { start, end } = header.declarationLocation.range;
			const next = newHeaders.get(mapLine(start.line));
			// A replacement ATX heading on the same line would orphan the Setext underline.
			if (!next || (header.isSetext && (!next.isSetext || next.declarationLocation.range.end.line + 1 !== mapLine(end.line + 1)))) {
				this.#logger.log(LogLevel.Debug, 'RenameProvider: rename would remove a heading', { document: doc.uri, line: start.line });
				return;
			}
			if (start.line === title?.start.line) {
				renamedSlug = next.slug.value;
			} else if (!header.slug.equals(next.slug)) {
				shifted.set(header, next.slug.value);
			}
		}
		return { shifted, renamedSlug };
	}

	#replaceFragment(builder: WorkspaceEditBuilder, ref: MdLinkReference, fragment: string): void {
		const source = ref.link.source;
		const range = source.hrefFragmentRange ?? ref.location.range;

		if (source.htmlAttribute) {
			const separator = source.htmlAttribute.fragmentSeparator;
			// A new leading digit can otherwise extend an unterminated character reference.
			if ((/^&#x[\da-f]+$/i.test(separator) && /^[\da-f]/i.test(fragment)) || (/^&#\d+$/.test(separator) && /^\d/.test(fragment))) {
				fragment = ';' + fragment;
			}
			fragment = escapeHtmlAttribute(fragment);
		}
		builder.replace(source.resource, range, fragment);
	}

	#renameExternalLink(allRefsInfo: MdReferencesResponse, newName: string): lsp.WorkspaceEdit {
		const builder = new WorkspaceEditBuilder();
		for (const ref of allRefsInfo.references) {
			if (ref.kind === MdReferenceKind.Link) {
				const source = ref.link.source;
				builder.replace(source.resource, ref.location.range, source.htmlAttribute ? escapeHtmlAttribute(newName) : newName);
			}
		}
		return builder.getEdit();
	}

	#renameReferenceLinks(document: ITextDocument, allRefsInfo: MdReferencesResponse, newName: string, token: lsp.CancellationToken) {
		const edits: lsp.TextEdit[] = [];

		for (const ref of allRefsInfo.references) {
			if (ref.kind !== MdReferenceKind.Link) {
				continue;
			}
			const { link } = ref;
			if (link.href.kind === HrefKind.Reference && (link.href.heading === 'shortcut' || link.href.heading === 'collapsed')) {
				// Make the label explicit so the visible heading text and its slug stay unchanged.
				const end = link.source.range.end;
				if (link.href.heading === 'shortcut') {
					edits.push(lsp.TextEdit.insert(end, `[${newName}]`));
				} else {
					edits.push(lsp.TextEdit.insert(translatePosition(end, { characterDelta: -1 }), newName));
				}
			} else {
				edits.push(lsp.TextEdit.replace(ref.location.range, newName));
			}
		}

		return this.#editWithUpdatedAnchors(document, edits, token);
	}

	async #getAllReferences(document: ITextDocument, position: lsp.Position, token: lsp.CancellationToken): Promise<MdReferencesResponse | undefined> {
		const version = document.version;

		if (this.#cachedRefs
			&& this.#cachedRefs.resource.fsPath === getDocUri(document).fsPath
			&& this.#cachedRefs.version === document.version
			&& arePositionsEqual(this.#cachedRefs.position, position)
		) {
			return this.#cachedRefs;
		}

		const references = await this.#referencesProvider.getReferencesAtPosition(document, position, token);
		if (token.isCancellationRequested) {
			return;
		}

		const triggerRef = references.find(ref => ref.isTriggerLocation);
		if (!triggerRef) {
			return undefined;
		}

		this.#cachedRefs = {
			resource: getDocUri(document),
			version,
			position,
			references,
			triggerRef
		};
		return this.#cachedRefs;
	}
}

export function getLinkRenameText(workspace: IWorkspace, source: MdLinkSource, newPath: URI, preferDotSlash = false): string | undefined {
	if (source.hrefText.startsWith('/')) {
		const root = resolveInternalDocumentLink(source.resource, '/', workspace);
		if (!root) {
			return undefined;
		}

		return '/' + path.posix.relative(root.resource.path, newPath.path);
	}

	return computeRelativePath(source.resource, newPath, preferDotSlash);
}

function newPathWithFragmentIfNeeded(newPath: string, link: MdLink): string {
	if (link.href.kind === HrefKind.Internal && link.href.fragment) {
		return newPath + '#' + link.href.fragment;
	}
	return newPath;
}

export function getLinkRenameEdit(link: MdLink, newPathText: string): lsp.TextEdit {
	const linkRange = link.source.hrefRange;

	// TODO: this won't be correct if the file name contains `\`
	newPathText = newPathText.replace(/\\/g, '/');
	if (hasExternalScheme(newPathText)) {
		newPathText = './' + newPathText;
	}
	if (link.source.htmlAttribute) {
		return { range: link.source.hrefPathRange, newText: escapeHtmlAttribute(newPathText) };
	}

	newPathText = newPathWithFragmentIfNeeded(newPathText, link);
	if (link.source.isAngleBracketLink) {
		if (!needsAngleBracketLink(newPathText)) {
			// Remove the angle brackets
			const range = lsp.Range.create(
				translatePosition(linkRange.start, { characterDelta: -1 }),
				translatePosition(linkRange.end, { characterDelta: 1 }));

			return { range, newText: newPathText };
		} else {
			return { range: linkRange, newText: escapeForAngleBracketLink(newPathText) };
		}
	}

	// We might need to use angle brackets for the link
	if (needsAngleBracketLink(newPathText)) {
		return { range: linkRange, newText: `<${escapeForAngleBracketLink(newPathText)}>` };
	}

	return { range: linkRange, newText: newPathText };
}
