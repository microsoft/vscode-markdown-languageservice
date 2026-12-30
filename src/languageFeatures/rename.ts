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
import { getReferenceLabelMatches, HrefKind, InternalHref, LinkDefinitionSet, MdLink, MdLinkDefinition, MdLinkKind, MdLinkSource } from '../types/documentLink.js';
import { InMemoryDocument, tempDocVersion } from '../types/inMemoryDocument.js';
import { arePositionsEqual, comparePosition, translatePosition } from '../types/position.js';
import { rangeContains, rangeIntersects } from '../types/range.js';
import { ITextDocument, getDocUri, getLine } from '../types/textDocument.js';
import { WorkspaceEditBuilder } from '../util/editBuilder.js';
import { isValidReferenceLabel } from '../util/linkDefinitions.js';
import { escapeHtmlAttribute } from '../util/mdBuilder.js';
import { escapeForAngleBracketLink, hasExternalScheme, needsAngleBracketLink, resolveInternalDocumentLink } from '../util/mdLinks.js';
import { computeRelativePath, isSameResource, parseLocationInfoFromFragment } from '../util/path.js';
import { tryDecodeUri } from '../util/uri.js';
import { URI, Utils } from '../util/vscodeUri.js';
import { createTargetMatcher, IWorkspace, statLinkToMarkdownFile } from '../workspace.js';
import { MdLinkComputer } from './documentLinks.js';
import { MdHeaderReference, MdHtmlIdReference, MdLinkReference, MdReference, MdReferenceKind, MdReferencesProvider } from './references.js';

export interface MdReferencesResponse {
	readonly references: readonly MdReference[];
	readonly triggerRef: MdReference;
}

function previewEdits(document: ITextDocument, edits: lsp.TextEdit[]) {
	const preview = new InMemoryDocument(getDocUri(document), document.getText(), tempDocVersion);
	return preview.replaceContents(preview.previewEdits(edits));
}

/** Match winning ids in source order, allowing a retained id to move within a replaced title. */
function trackIdLocations(doc: ITextDocument, preview: ITextDocument, edits: readonly lsp.TextEdit[]) {
	const uri = getDocUri(doc).toString();
	const offsets = edits.map(edit => ({
		start: doc.offsetAt(edit.range.start),
		end: doc.offsetAt(edit.range.end),
		length: edit.newText.length,
	})).sort((a, b) => a.start - b.start);
	let index = 0;
	let delta = 0;
	return (before: lsp.Location, after: lsp.Location) => {
		if (before.uri !== uri || after.uri !== uri) {
			return before === after;
		}
		const start = doc.offsetAt(before.range.start);
		const next = preview.offsetAt(after.range.start);
		while (index < offsets.length && offsets[index].end <= start) {
			const edit = offsets[index++];
			delta += edit.length - (edit.end - edit.start);
		}
		const edit = offsets[index];
		if (edit && edit.start <= start) {
			return next >= edit.start + delta && next < edit.start + delta + edit.length;
		}
		return next === start + delta;
	};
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

			return this.#editWithUpdatedAnchors(doc, [lsp.TextEdit.replace(range, replacement)], token, { entry: existingHeader.header, refs: allRefsInfo.references });
		}

		const newSlug = this.#slugifier.fromHeading(newHeaderText);
		const id = this.#findHtmlIdDeclaration(allRefsInfo.references);
		if (id) {
			const doc = await this.#workspace.openMarkdownDocument(URI.parse(id.location.uri));
			if (!doc || token.isCancellationRequested) {
				this.#logger.log(LogLevel.Debug, 'RenameProvider: cannot open HTML id document', { document: id.location.uri });
				return;
			}
			const edits = [lsp.TextEdit.replace(id.location.range, newSlug.value)];
			const link = id.containingLink;
			if (link?.href.kind === HrefKind.Reference) {
				const explicit = makeLabelExplicit(link, link.href.ref);
				if (explicit) {
					edits.push(explicit);
				}
			}
			return this.#editWithUpdatedAnchors(doc, edits, token, { entry: id.htmlId, refs: allRefsInfo.references });
		}

		const builder = new WorkspaceEditBuilder();
		if (!newSlug.value || parseLocationInfoFromFragment(newSlug.value)) {
			this.#logger.log(LogLevel.Debug, 'RenameProvider: fragment would point to the top of the file or a line number');
			return;
		}
		for (const ref of allRefsInfo.references) {
			if (ref.kind === MdReferenceKind.Link) {
				this.#replaceFragment(builder, ref, !ref.link.source.hrefFragmentRange || ref.link.href.kind === HrefKind.External ? newHeaderText : newSlug.value);
			}
		}
		return builder.getEdit();
	}

	async #editWithUpdatedAnchors(doc: ITextDocument, edits: lsp.TextEdit[], token: lsp.CancellationToken, rename?: { entry: TocEntry; refs: readonly MdReference[] }): Promise<lsp.WorkspaceEdit | undefined> {
		const builder = new WorkspaceEditBuilder();
		const uri = getDocUri(doc);
		const changes = await this.#getAnchorChanges(doc, edits, rename?.entry, token);
		if (!changes) {
			return;
		}

		const updateLinks = (refs: readonly MdReference[], target: TocEntry | undefined, checkOnly = false) => {
			for (const ref of refs) {
				if (ref.kind !== MdReferenceKind.Link) {
					continue;
				}
				// The title edit already removes links embedded in it.
				const fragment = ref.link.source.hrefFragmentRange ?? ref.location.range;
				if (changes.title && isSameResource(ref.link.source.resource, uri) && rangeIntersects(changes.title.range, fragment)) {
					continue;
				}
				const { isAngleBracketLink } = ref.link.source;
				if (target && ref.link.href.kind === HrefKind.Internal && changes.newToc.lookByLink({ fragment: ref.link.href.fragment, isAngleBracketLink }) === target) {
					continue;
				}
				const slug = target?.slug.value;
				if (checkOnly || !slug || changes.newToc.lookByLink({ fragment: slug, isAngleBracketLink }) !== target) {
					this.#logger.log(LogLevel.Debug, 'RenameProvider: rename would remove or redirect a linked anchor', { document: doc.uri });
					return false;
				}
				this.#replaceFragment(builder, ref, slug);
			}
			return true;
		};

		if (changes.shifted.size) {
			const links = await this.#referencesProvider.getLinksToAnchors(doc, changes.oldToc, [...changes.shifted.keys()], token);
			if (token.isCancellationRequested) {
				return;
			}
			for (const [anchor, target] of changes.shifted) {
				if (!updateLinks(links.get(anchor) ?? [], target, target && anchor.slug.equals(target.slug))) {
					return;
				}
			}
		}
		for (const edit of edits) {
			builder.replace(uri, edit.range, edit.newText);
		}
		if (rename && !updateLinks(rename.refs, changes.renamed)) {
			return;
		}
		return builder.getEdit();
	}

	async #getAnchorChanges(doc: ITextDocument, edits: lsp.TextEdit[], entry: TocEntry | undefined, token: lsp.CancellationToken) {
		const oldToc = await this.#tableOfContentProvider.getForContainingDoc(doc, token, { includeHtmlIds: true });
		if (token.isCancellationRequested) {
			return;
		}
		const shifted = new Map<TocEntry, TocEntry | undefined>();
		let renamed: TocEntry | undefined;
		const title = entry?.kind === 'header' ? edits[0] : undefined;
		if (!entry && !oldToc.entries.length) {
			return { oldToc, newToc: oldToc, shifted, renamed, title };
		}

		const uri = getDocUri(doc).toString();
		// A renamed definition can also resolve other labels and change a heading's visible text.
		const editedDoc = previewEdits(doc, edits);
		const preview = await TableOfContents.create(this.#parser, editedDoc, token, { includeHtmlIds: true });
		const newToc = await this.#tableOfContentProvider.getForContainingDoc(doc, token, { includeHtmlIds: true }, preview);
		if (token.isCancellationRequested) {
			return;
		}

		if (entry?.kind === 'html-id') {
			const next = newToc.lookupByFragment(edits[0].newText);
			if (next?.kind === 'html-id' && next.declarationLocation.uri === uri && arePositionsEqual(next.declarationLocation.range.start, edits[0].range.start)) {
				renamed = next;
			}
		}
		if (oldToc.entries.length > oldToc.headers.length) {
			const sameId = trackIdLocations(doc, editedDoc, edits);
			for (const id of oldToc.entries) {
				if (id.kind !== 'html-id' || id === entry) {
					continue;
				}
				const next = newToc.lookupBySlug(id.slug);
				if (next?.kind !== 'html-id' || !sameId(id.declarationLocation, next.declarationLocation)) {
					shifted.set(id, undefined);
				}
			}
		}

		// A new literal id can claim an angle-bracket link even when its heading's slug hasn't changed.
		const checkHeadingLinks = newToc.entries.some(id => id.kind === 'html-id' && oldToc.lookupBySlug(id.slug)?.kind !== 'html-id');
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

		const newHeaders = new Map(preview.headers.map(entry => [entry.declarationLocation.range.start.line, entry]));
		for (const header of oldToc.headers) {
			if (header.declarationLocation.uri !== uri) {
				if (checkHeadingLinks || newToc.lookupBySlug(header.slug) !== header) {
					shifted.set(header, header);
				}
				continue;
			}
			const { start, end } = header.declarationLocation.range;
			const next = newHeaders.get(mapLine(start.line));
			// A replacement ATX heading on the same line would orphan the Setext underline.
			if (!next || (header.isSetext && (!next.isSetext || next.declarationLocation.range.end.line + 1 !== mapLine(end.line + 1)))) {
				this.#logger.log(LogLevel.Debug, 'RenameProvider: rename would remove a heading', { document: doc.uri, line: start.line });
				return;
			}
			if (start.line === title?.range.start.line) {
				renamed = next;
			} else if (checkHeadingLinks || !header.slug.equals(next.slug) || (newToc !== preview && newToc.lookupBySlug(next.slug) !== next)) {
				shifted.set(header, next);
			}
		}

		// Links removed by the title edit need no separate edit, but links in the
		// replacement must not silently lose their original destination.
		if (title && /[#&]/.test(title.newText)) {
			const start = editedDoc.offsetAt(title.range.start);
			const end = start + title.newText.length;
			const matches = createTargetMatcher(this.#configuration, this.#workspace, getDocUri(doc));
			const links = await new MdLinkComputer(this.#parser, this.#workspace).getAllLinks(editedDoc, token);
			for (const link of links) {
				const offset = editedDoc.offsetAt(link.source.hrefRange.start);
				if (offset < start || offset >= end || link.href.kind !== HrefKind.Internal || !link.href.fragment || !await matches(link.href.path)) {
					continue;
				}
				const destination = { fragment: link.href.fragment, isAngleBracketLink: link.source.isAngleBracketLink };
				const old = oldToc.lookByLink(destination);
				const self = old === entry;
				if (!old || (!self && !shifted.has(old))) {
					continue;
				}
				const expected = self ? renamed : shifted.get(old);
				if (!expected || newToc.lookByLink(destination) !== expected) {
					this.#logger.log(LogLevel.Debug, 'RenameProvider: replacement title contains a stale link', { document: doc.uri });
					return;
				}
			}
		}
		return token.isCancellationRequested ? undefined : { oldToc, newToc, shifted, renamed, title };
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

	async #renameReferenceLinks(document: ITextDocument, allRefsInfo: MdReferencesResponse, newName: string, token: lsp.CancellationToken) {
		if (!isValidReferenceLabel(newName)) {
			this.#logger.log(LogLevel.Debug, 'RenameProvider: invalid reference label', { document: document.uri });
			return;
		}
		const declaration = allRefsInfo.references.find(ref => ref.isDefinition);
		const definition = declaration?.kind === MdReferenceKind.Link && declaration.link.kind === MdLinkKind.Definition ? declaration.link : undefined;
		if (definition) {
			const existing = await this.#referencesProvider.getLinkDefinition(document, newName);
			if (token.isCancellationRequested) {
				return;
			}
			if (existing && existing !== definition) {
				this.#logger.log(LogLevel.Debug, 'RenameProvider: reference label already defined', { document: document.uri });
				return;
			}
		}

		const edits: lsp.TextEdit[] = [];
		for (const ref of allRefsInfo.references) {
			if (ref.kind !== MdReferenceKind.Link) {
				continue;
			}
			const explicit = ref.link.href.kind === HrefKind.Reference && ref.link.href.heading
				? makeLabelExplicit(ref.link, newName)
				: undefined;
			edits.push(explicit ?? lsp.TextEdit.replace(ref.location.range, newName));
		}

		// A code span or HTML token can consume a closing bracket even in a syntactically valid key.
		if (definition && /[`<]/.test(newName) && !await this.#preservesReferenceBindings(document, edits, definition, newName, token)) {
			this.#logger.log(LogLevel.Debug, 'RenameProvider: reference would lose its definition', { document: document.uri });
			return;
		}
		return this.#editWithUpdatedAnchors(document, edits, token);
	}

	async #preservesReferenceBindings(document: ITextDocument, edits: lsp.TextEdit[], definition: MdLinkDefinition, newName: string, token: lsp.CancellationToken) {
		const preview = previewEdits(document, edits);
		const links = await new MdLinkComputer(this.#parser, this.#workspace).getAllLinks(preview, token);
		const renamed = new LinkDefinitionSet(links).lookup(newName);
		if (token.isCancellationRequested || !renamed || renamed.isInParagraph !== definition.isInParagraph) {
			return false;
		}

		const matches = new Set<number>();
		for (const { range } of getReferenceLabelMatches(links, renamed)) {
			matches.add(preview.offsetAt(range.start));
		}
		const padding = newName.search(/[^ \t]/);
		let delta = 0;
		for (const edit of edits.slice().sort((a, b) => comparePosition(a.range.start, b.range.start))) {
			const start = document.offsetAt(edit.range.start);
			const offset = start + delta;
			if (arePositionsEqual(edit.range.start, definition.ref.range.start)) {
				if (offset !== preview.offsetAt(renamed.ref.range.start)) {
					return false;
				}
			} else if (!matches.has(offset + edit.newText.indexOf(newName) + padding)) {
				return false;
			}
			delta += edit.newText.length - (document.offsetAt(edit.range.end) - start);
		}
		return true;
	}

	async #getAllReferences(document: ITextDocument, position: lsp.Position, token: lsp.CancellationToken): Promise<MdReferencesResponse | undefined> {
		// Other documents and notebook cells can change between prepare and rename.
		const references = await this.#referencesProvider.getReferencesAtPosition(document, position, token);
		if (token.isCancellationRequested) {
			return;
		}

		const triggerRef = references.find(ref => ref.isTriggerLocation);
		return triggerRef && { references, triggerRef };
	}
}

// Separate an implicit reference key from the visible text before editing either one.
function makeLabelExplicit(link: MdLink, label: string): lsp.TextEdit | undefined {
	if (link.href.kind === HrefKind.Reference) {
		const end = link.source.range.end;
		if (link.href.syntax === 'shortcut') {
			return lsp.TextEdit.insert(end, `[${label}]`);
		}
		if (link.href.syntax === 'collapsed') {
			return lsp.TextEdit.insert(translatePosition(end, { characterDelta: -1 }), label);
		}
	}
	return undefined;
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
