/**
 * What the (future) Facebook crawl step must produce for one "pass sân" post
 * before {@link CrawledCourtPassService.createCrawledCourtPass} stores it.
 * Times are ISO instants; fields the extractor cannot determine are null.
 */
export interface ExtractedCourtPassDto {
  sportType?: string | null;
  /** A Vmito venue id the extractor matched; re-verified on ingest. */
  venueId?: string | null;
  venue?: {
    name?: string | null;
    address?: string | null;
    district?: string | null;
    city?: string | null;
  } | null;
  startTime: string;
  endTime?: string | null;
  courtCount?: number | null;
  courtNames?: string | null;
  price?: number | null;
  originalPrice?: number | null;
  contactName?: string | null;
  contactPhone?: string | null;
  /** The post text (or a cleaned excerpt), shown as the note. */
  note?: string | null;
}

export interface CrawledCourtPassMeta {
  authorName?: string;
  authorUrl?: string;
  authorAvatar?: string;
  groupUrl?: string;
  images?: string[];
  crawlFingerprint?: string;
}
