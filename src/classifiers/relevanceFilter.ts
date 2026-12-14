import type { ObjectLeadInput, ResolvedListingInput } from '../core/types.js';

export interface RelevanceJudgment {
  keep: boolean;
  score: number; // 0-100
  label: 'approved' | 'rejected' | 'unreviewed';
  reasons: string[];
}

export interface RelevanceClassifier {
  name: string;
  evaluate: (
    listing: ResolvedListingInput,
    lead?: ObjectLeadInput | null,
  ) => RelevanceJudgment;
}

const NOISE_PATTERNS: Array<{ re: RegExp; reason: string; penalty: number; gearOnly?: boolean }> = [
  { re: /\b(tab book|sheet music|songbook|guitar tab|piano score)\b/i, reason: 'sheet_music_noise', penalty: 60, gearOnly: true },
  { re: /\b(magazine|drummer magazine|guitar world|back issue|issue #\d+)\b/i, reason: 'magazine_noise', penalty: 55, gearOnly: true },
  { re: /\b(pdf download|digital download|printable|mp3)\b/i, reason: 'digital_pdf_noise', penalty: 50 },
  { re: /\b(phone case|mouse ?pad|coffee mug|sticker pack|keychain|guitar pick|plectrum)\b/i, reason: 'generic_commodity_merch', penalty: 42 },
  { re: /\b(replacement knob|screw set|dust cover only|empty box|owner'?s manual)\b/i, reason: 'spare_part_not_object', penalty: 50 },
];

/**
 * V1 Heuristic Relevance Classifier.
 * Designed with the exact same interface as a future trained ONNX / DeBERTa / LoRA classifier
 * so specialized domain classifiers can be swapped in seamlessly.
 */
export const heuristicRelevanceClassifier: RelevanceClassifier = {
  name: 'heuristic-v1',
  evaluate(listing, lead) {
    let score = listing.qualityScore ?? 65;
    const reasons: string[] = [];
    const text = `${listing.title} ${listing.subtitle ?? ''}`;

    for (const rule of NOISE_PATTERNS) {
      if (rule.gearOnly && listing.category !== 'gear') continue;
      if (rule.re.test(text)) {
        score -= rule.penalty;
        reasons.push(rule.reason);
      }
    }

    if (listing.priceDisplay) {
      score += 8;
      reasons.push('has_live_price');
    }
    if (listing.imageUrl) {
      score += 6;
      reasons.push('has_product_image');
    }
    if (listing.associatedPerson) {
      score += 5;
      reasons.push('person_attributed');
    }
    if (listing.evidenceUrl) {
      score += 4;
      reasons.push('has_source_evidence');
    }

    // Token overlap boost when hydrated from an ObjectLead
    if (lead) {
      const leadTokens = lead.name
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((t) => t.length >= 3);
      const listingLower = listing.title.toLowerCase();
      const hits = leadTokens.filter((t) => listingLower.includes(t)).length;
      if (leadTokens.length > 0 && hits / leadTokens.length >= 0.4) {
        score += 7;
        reasons.push('strong_lead_match');
      }
    }

    const clamped = Math.max(0, Math.min(100, Math.round(score)));
    const keep = clamped >= 40;

    return {
      keep,
      score: clamped,
      label: keep ? 'unreviewed' : 'rejected',
      reasons,
    };
  },
};

export function runRelevancePipeline(
  listings: ResolvedListingInput[],
  leads: ObjectLeadInput[],
  classifiers: RelevanceClassifier[] = [heuristicRelevanceClassifier],
): Array<{ listing: ResolvedListingInput; judgment: RelevanceJudgment }> {
  const leadMap = new Map(leads.map((l) => [l.leadKey, l]));

  return listings.map((listing) => {
    const lead = listing.leadKey ? leadMap.get(listing.leadKey) ?? null : null;
    const judgments = classifiers.map((c) => c.evaluate(listing, lead));
    const avgScore = Math.round(
      judgments.reduce((sum, j) => sum + j.score, 0) / Math.max(1, judgments.length),
    );
    const keep = judgments.every((j) => j.keep);
    const reasons = Array.from(new Set(judgments.flatMap((j) => j.reasons)));

    return {
      listing: {
        ...listing,
        qualityScore: avgScore,
        metadata: {
          ...(listing.metadata ?? {}),
          relevanceReasons: reasons,
        },
      },
      judgment: {
        keep,
        score: avgScore,
        label: keep ? 'unreviewed' : 'rejected',
        reasons,
      },
    };
  });
}
