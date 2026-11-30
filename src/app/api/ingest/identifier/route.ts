import { NextRequest, NextResponse } from 'next/server';
import { normalizeIdentifier } from '@/lib/parsers/identifier-normalizer';
import { resolveEuropePmcArticle } from '@/lib/parsers/europe-pmc';
import { fetchCrossrefMetadata } from '@/lib/parsers/crossref';
import { extractBiomedicalPdf } from '@/lib/parsers/pdf-extractor';
import { cleanBiomedicalTitle, cleanBiomedicalAuthors } from '@/lib/parsers/title-sanitizer';
import { buildVancouverCitation } from '@/lib/parsers/vancouver-formatter';
import { ParsedManuscriptPayload } from '@/lib/schemas/ingestion.schema';
import { safeFetchUrl, SsrfError, HttpFetchError } from '@/lib/security/ssrf-guard';
import crypto from 'crypto';

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ');
}

function extractMetaMap(html: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  const metaTags = html.matchAll(/<meta\b([^>]+)>/gi);
  for (const tag of metaTags) {
    const attrs = tag[1];
    const nameMatch = attrs.match(/(?:name|property)\s*=\s*["']([^"']+)["']/i);
    const contentMatch = attrs.match(/content\s*=\s*["']([^"']*)["']/i);
    if (nameMatch && contentMatch) {
      const key = nameMatch[1].toLowerCase().trim();
      const val = decodeHtmlEntities(contentMatch[1]).trim();
      if (val) {
        const list = map.get(key) || [];
        list.push(val);
        map.set(key, list);
      }
    }
  }
  return map;
}

function firstMeta(map: Map<string, string[]>, keys: string[]): string | undefined {
  for (const k of keys) {
    const vals = map.get(k.toLowerCase());
    if (vals && vals.length > 0) return vals[0];
  }
  return undefined;
}

function allMeta(map: Map<string, string[]>, keys: string[]): string[] {
  const out: string[] = [];
  for (const k of keys) {
    const vals = map.get(k.toLowerCase());
    if (vals) out.push(...vals);
  }
  return out;
}

function isBotBlockHtml(title: string, bodyText: string): boolean {
  const t = title.toLowerCase();
  if (/^(access restricted|just a moment\.\.\.|attention required!?|robot check|403 forbidden|429 too many requests|verify you are human)/i.test(t)) {
    return true;
  }
  if (/detected unusual activity from your device|enable javascript and cookies to continue|cf-browser-verification|why have i been blocked/i.test(bodyText)) {
    return true;
  }
  return false;
}

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

const BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  Accept:
    'application/pdf,text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const rawInput = body?.rawInput;

    if (!rawInput || typeof rawInput !== 'string') {
      return NextResponse.json({ error: 'Missing or invalid identifier input' }, { status: 400 });
    }

    const normalized = normalizeIdentifier(rawInput);

    if (normalized.type === 'UNKNOWN') {
      return NextResponse.json(
        {
          error: `Invalid identifier "${rawInput}". Please enter a valid DOI (10.xxxx/...), PMID, PMCID (PMC...), or article URL.`,
        },
        { status: 422 }
      );
    }

    const isDirectUrl =
      normalized.type === 'URL' || /^https?:\/\//i.test(normalized.normalizedValue);

    // -------------------------------------------------------------
    // 1. DIRECT URL INGESTION ENGINE (PDFs & OPEN-ACCESS WEBPAGES)
    // -------------------------------------------------------------
    if (isDirectUrl) {
      const targetUrl = normalized.normalizedValue;

      try {
        const fetchRes = await safeFetchUrl(targetUrl, {
          headers: BROWSER_HEADERS,
          maxRedirects: 3,
          timeoutMs: 15000,
          maxSizeBytes: 25 * 1024 * 1024,
        });

        const contentType = fetchRes.contentType || '';
        const isPdfMagic =
          fetchRes.buffer.length >= 5 && fetchRes.buffer.subarray(0, 5).toString('ascii') === '%PDF-';
        const isPdfUrl =
          targetUrl.toLowerCase().includes('.pdf') ||
          contentType.toLowerCase().includes('application/pdf') ||
          contentType.toLowerCase().includes('application/octet-stream') ||
          isPdfMagic;

        // 1A. Direct PDF Binary Ingestion
        if (isPdfUrl) {
          const uint8Array = new Uint8Array(fetchRes.buffer);
          const extracted = await extractBiomedicalPdf(uint8Array);

          const payload: ParsedManuscriptPayload = {
            id: crypto.randomUUID(),
            metadata: {
              title: extracted.metadata.title,
              authors: extracted.metadata.authors,
              journal: extracted.metadata.journal || 'Journal Not Specified',
              publicationYear: extracted.metadata.year || new Date().getFullYear(),
              doi: extracted.metadata.doi,
              vancouverCitation: extracted.metadata.vancouverCitation,
              sourceDepth: 'FULL_TEXT_PDF',
              openAccess: true,
              resolvedUrl: fetchRes.finalUrl,
            },
            abstract: extracted.abstract,
            fullText: extracted.text,
            sections: extracted.sections,
            tablesRaw: [],
            pageCount: extracted.pageCount,
            contentAvailable: true,
            extractedAt: new Date().toISOString(),
          };

          return NextResponse.json(payload);
        }

        // 1B. HTML Open-Access Article Ingestion
        const html = fetchRes.buffer.toString('utf-8');
        const metaMap = extractMetaMap(html);

        // Check if the HTML links to a full-text PDF via Highwire / Dublin Core meta tags
        const pdfMetaUrl = firstMeta(metaMap, ['citation_pdf_url', 'dc.relation.isformatof']);
        if (pdfMetaUrl) {
          try {
            const fullPdfUrl = new URL(pdfMetaUrl, fetchRes.finalUrl).toString();
            const pdfRes = await safeFetchUrl(fullPdfUrl, {
              headers: BROWSER_HEADERS,
              maxRedirects: 3,
              timeoutMs: 15000,
              maxSizeBytes: 25 * 1024 * 1024,
            });
            const extracted = await extractBiomedicalPdf(new Uint8Array(pdfRes.buffer));
            const payload: ParsedManuscriptPayload = {
              id: crypto.randomUUID(),
              metadata: {
                title: extracted.metadata.title,
                authors: extracted.metadata.authors,
                journal: extracted.metadata.journal || 'Biomedical Journal',
                publicationYear: extracted.metadata.year || new Date().getFullYear(),
                doi: extracted.metadata.doi,
                vancouverCitation: extracted.metadata.vancouverCitation,
                sourceDepth: 'FULL_TEXT_PDF',
                openAccess: true,
                resolvedUrl: pdfRes.finalUrl,
              },
              abstract: extracted.abstract,
              fullText: extracted.text,
              sections: extracted.sections,
              tablesRaw: [],
              pageCount: extracted.pageCount,
              contentAvailable: true,
              extractedAt: new Date().toISOString(),
            };
            return NextResponse.json(payload);
          } catch (pdfFollowErr: any) {
            if (pdfFollowErr instanceof SsrfError) {
              return NextResponse.json({ error: pdfFollowErr.message }, { status: 403 });
            }
            console.warn('Could not follow citation_pdf_url, falling back to HTML parsing:', pdfFollowErr);
          }
        }

          // Parse Article Metadata from HTML Meta Tags (attribute-order independent)
          const rawTitle =
            firstMeta(metaMap, ['citation_title', 'dc.title', 'og:title', 'title']) ||
            decodeHtmlEntities(html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1] || '');
          const cleanTitle = cleanBiomedicalTitle(rawTitle);

          const rawAuthors = allMeta(metaMap, ['citation_author', 'dc.creator']);
          const authors = cleanBiomedicalAuthors(rawAuthors);

          const journal =
            firstMeta(metaMap, ['citation_journal_title', 'dc.source', 'og:site_name']) ||
            'Biomedical Journal';

          const rawDate = firstMeta(metaMap, ['citation_publication_date', 'citation_date', 'dc.date']) || '';
          const yearMatch = rawDate.match(/\b(\d{4})\b/);
          const publicationYear = yearMatch ? parseInt(yearMatch[1], 10) : new Date().getFullYear();

          const rawDoiMeta = firstMeta(metaMap, ['citation_doi', 'dc.identifier', 'prism.doi']);
          const doiExtracted = rawDoiMeta?.match(/10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+/)?.[0];
          const doi = doiExtracted ? doiExtracted.replace(/[.,;)]+$/, '') : undefined;

          // Extract Abstract from meta or common DOM selectors
          let abstractText = (
            firstMeta(metaMap, ['citation_abstract', 'dc.description', 'og:description', 'description']) || ''
          )
            .replace(/<[^>]+>/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();

          if (!abstractText || abstractText.length < 50) {
            const bodyAbstractMatch = html.match(/(?:<section[^>]*class=["'][^"']*abstract[^"']*["'][^>]*>|<div[^>]*class=["'][^"']*abstract[^"']*["'][^>]*>)([\s\S]*?)<\/(?:section|div)>/i);
            if (bodyAbstractMatch) {
              abstractText = decodeHtmlEntities(bodyAbstractMatch[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
            }
          }

          // Clean body text
          const bodyText = decodeHtmlEntities(
            html
              .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, ' ')
              .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, ' ')
              .replace(/<[^>]+>/g, ' ')
          )
            .replace(/\s+/g, ' ')
            .trim();

          if (isBotBlockHtml(rawTitle, bodyText)) {
            const host = new URL(fetchRes.finalUrl).hostname;
            return NextResponse.json(
              {
                error: `The publisher website (${host}) blocked automated access with an anti-bot challenge. Please enter the article's DOI or PMID instead, or download and upload the PDF directly.`,
              },
              { status: 422 }
            );
          }

          // If HTML had a DOI but no substantial abstract, try enriching from Europe PMC / Crossref
          if (doi && (!abstractText || abstractText.length < 50)) {
            const pmcFromDoi = await resolveEuropePmcArticle(doi).catch(() => null);
            if (pmcFromDoi && pmcFromDoi.abstract && pmcFromDoi.abstract.length > 50) {
              return NextResponse.json({
                id: crypto.randomUUID(),
                metadata: {
                  title: pmcFromDoi.title,
                  authors: pmcFromDoi.authors,
                  journal: pmcFromDoi.journal,
                  publicationYear: pmcFromDoi.publicationYear,
                  volume: pmcFromDoi.volume,
                  issue: pmcFromDoi.issue,
                  pages: pmcFromDoi.pages,
                  doi: pmcFromDoi.doi,
                  pmid: pmcFromDoi.pmid,
                  pmcid: pmcFromDoi.pmcid,
                  vancouverCitation: pmcFromDoi.vancouverCitation,
                  sourceDepth: pmcFromDoi.sourceDepth,
                  openAccess: pmcFromDoi.openAccess,
                  resolvedUrl: fetchRes.finalUrl,
                  publicationTypes: pmcFromDoi.publicationTypes,
                  meshHeadings: pmcFromDoi.meshHeadings,
                  affiliations: pmcFromDoi.affiliations,
                },
                retraction: pmcFromDoi.retraction,
                abstract: pmcFromDoi.abstract,
                fullText: pmcFromDoi.fullText,
                sections: pmcFromDoi.sections,
                tablesRaw: pmcFromDoi.tablesRaw,
                contentAvailable: true,
                extractedAt: new Date().toISOString(),
              } satisfies ParsedManuscriptPayload);
            }
          }

          const vancouverCitation = buildVancouverCitation({
            authors,
            title: cleanTitle,
            journal,
            year: publicationYear,
            doi,
          });

          const payload: ParsedManuscriptPayload = {
            id: crypto.randomUUID(),
            metadata: {
              title: cleanTitle,
              authors,
              journal,
              publicationYear,
              doi,
              vancouverCitation,
              sourceDepth: 'FULL_TEXT_HTML',
              openAccess: true,
              resolvedUrl: fetchRes.finalUrl,
            },
            abstract: abstractText || cleanTitle,
            fullText: bodyText.slice(0, 40000),
            sections: [{ heading: 'Abstract', content: abstractText || cleanTitle }],
            tablesRaw: [],
            contentAvailable: !!((abstractText && abstractText.trim().length > 30) || (bodyText && bodyText.trim().length > 100)),
            extractedAt: new Date().toISOString(),
          };

          return NextResponse.json(payload);
      } catch (urlFetchError: any) {
        if (urlFetchError instanceof SsrfError) {
          return NextResponse.json({ error: urlFetchError.message }, { status: 403 });
        }
        const host = (() => {
          try {
            return new URL(targetUrl).hostname;
          } catch {
            return targetUrl;
          }
        })();
        if (urlFetchError instanceof HttpFetchError) {
          if ([401, 403, 429, 503].includes(urlFetchError.status)) {
            return NextResponse.json(
              {
                error: `The publisher website (${host}) blocked or rate-limited automated access (HTTP ${urlFetchError.status}). Please enter the article's DOI or PMID instead, or download and upload the PDF directly.`,
              },
              { status: 422 }
            );
          }
          if (urlFetchError.status === 404) {
            return NextResponse.json(
              {
                error: `The article URL returned HTTP 404 (Not Found). Please check the URL, enter the DOI/PMID, or upload the PDF directly.`,
              },
              { status: 404 }
            );
          }
          return NextResponse.json(
            {
              error: `The publisher website (${host}) returned HTTP ${urlFetchError.status}. Please enter the article's DOI/PMID or upload the PDF directly.`,
            },
            { status: 502 }
          );
        }
        console.warn(`Direct URL fetch failed for ${targetUrl}:`, urlFetchError?.message);
        return NextResponse.json(
          {
            error: `Could not retrieve the article from ${host} (${urlFetchError?.message || 'connection failed'}). Please enter the article's DOI/PMID or upload the PDF directly.`,
          },
          { status: 502 }
        );
      }
    }

    // -------------------------------------------------------------
    // 2. EUROPE PMC RESOLUTION (PMID / PMCID / JATS XML)
    // -------------------------------------------------------------
    let pmcResolved = await resolveEuropePmcArticle(normalized.normalizedValue);

    // -------------------------------------------------------------
    // 3. CROSSREF RESOLUTION (FALLBACK FOR DOI)
    // -------------------------------------------------------------
    if (!pmcResolved && normalized.type === 'DOI') {
      const crossrefMeta = await fetchCrossrefMetadata(normalized.normalizedValue);
      if (crossrefMeta) {
        const hasContent = !!(crossrefMeta.abstract && crossrefMeta.abstract.trim().length > 30);
        const payload: ParsedManuscriptPayload = {
          id: crypto.randomUUID(),
          metadata: {
            title: crossrefMeta.title,
            authors: crossrefMeta.authors,
            journal: crossrefMeta.journal,
            publicationYear: crossrefMeta.publicationYear,
            volume: crossrefMeta.volume,
            issue: crossrefMeta.issue,
            pages: crossrefMeta.pages,
            doi: crossrefMeta.doi,
            vancouverCitation: crossrefMeta.vancouverCitation,
            sourceDepth: 'ABSTRACT_ONLY_FALLBACK',
            openAccess: false,
          },
          abstract: hasContent ? crossrefMeta.abstract! : '',
          fullText: '',
          sections: hasContent ? [{ heading: 'Abstract', content: crossrefMeta.abstract! }] : [],
          tablesRaw: [],
          contentAvailable: hasContent,
          extractedAt: new Date().toISOString(),
        };
        return NextResponse.json(payload);
      }
    }

    if (!pmcResolved) {
      return NextResponse.json(
        {
          error: `Unable to locate article with identifier "${normalized.normalizedValue}". Please verify the identifier or upload the PDF directly.`,
        },
        { status: 404 }
      );
    }

    const pmcHasContent = !!(
      (pmcResolved.abstract &&
        pmcResolved.abstract.trim().length > 30 &&
        !pmcResolved.abstract.includes('Abstract unavailable')) ||
      (pmcResolved.fullText && pmcResolved.fullText.trim().length > 100)
    );

    const payload: ParsedManuscriptPayload = {
      id: crypto.randomUUID(),
      metadata: {
        title: pmcResolved.title,
        authors: pmcResolved.authors,
        journal: pmcResolved.journal,
        publicationYear: pmcResolved.publicationYear,
        volume: pmcResolved.volume,
        issue: pmcResolved.issue,
        pages: pmcResolved.pages,
        doi: pmcResolved.doi,
        pmid: pmcResolved.pmid,
        pmcid: pmcResolved.pmcid,
        vancouverCitation: pmcResolved.vancouverCitation,
        sourceDepth: pmcResolved.sourceDepth,
        openAccess: pmcResolved.openAccess,
        publicationTypes: pmcResolved.publicationTypes,
        meshHeadings: pmcResolved.meshHeadings,
        affiliations: pmcResolved.affiliations,
      },
      retraction: pmcResolved.retraction,
      abstract: pmcResolved.abstract,
      fullText: pmcResolved.fullText,
      sections: pmcResolved.sections,
      tablesRaw: pmcResolved.tablesRaw,
      contentAvailable: pmcHasContent,
      extractedAt: new Date().toISOString(),
    };

    return NextResponse.json(payload);
  } catch (err: any) {
    if (err instanceof SsrfError) {
      return NextResponse.json({ error: err.message }, { status: 403 });
    }
    console.error('Error in identifier resolution route:', err);
    return NextResponse.json(
      { error: err?.message || 'Failed to resolve article identifier' },
      { status: 500 }
    );
  }
}
