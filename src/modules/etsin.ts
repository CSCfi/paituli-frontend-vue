
import type { Dataset, MetadataParse } from '@/shared/types'
import { currentLocale } from './locale';
import { URLS } from '@/shared/constants';

// Fetch a dataset's metadata from Etsin and parse it
export async function fetchEtsinMetadata(dataset: Dataset): Promise<MetadataParse> {
  const response = await fetch(`${URLS.ETSIN_METADATA_JSON_BASE}${dataset.meta}`)
  if (!response.ok) throw new Error(`HTTP code ${response.status}`)
  const { results } = await response.json() as { results: MetadataLike[] }
  if (!results.length) throw new Error(`No Metax record for ${dataset.meta}`)
  return parseMetadata(results[0]);
}

// Metax keys translated text by language code; English is always present
type Localized = Partial<Record<string, string>>

interface MetadataLike {
  remote_resources?: {
    title?: Localized
    download_url?: string | null
  }[]
  description?: Localized
}

// For extracting a human-readable description from Etsin metadata
function parseMetadata(metadata: MetadataLike): MetadataParse {

  const localized = (text?: Localized) => text?.[currentLocale.value] ?? text?.en

  const links = (metadata.remote_resources || []).flatMap((item) => {
    const title = localized(item.title)
    const url = item.download_url
    if (!title || !url || url.toLowerCase().includes('paituli.csc.fi/download')) return []
    return [{ title, url }]
  })

  const desc = localized(metadata.description)

  const parseMarkdownishText = (text: string): string => {
    // Markdown-style [title](url)
    text = text.replace(/\[([^\]]+)\]\((http.*?)\)/g, '<a href="$2" target="_blank">$1</a>')
    // <http://example.com>
    text = text.replace(/<http(.*?)>/g, '<a href="http$1" target="_blank">http$1</a>')
    // Line breaks
    return text.replace(/(\r\n|\n|\r)/gm, '<br>')
    // Would we need further sanitization?
  }

  return {
    description: parseMarkdownishText(desc ?? ''),
    links: links
  }
}
