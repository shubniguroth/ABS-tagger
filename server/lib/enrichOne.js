// server/lib/enrichOne.js
//
// Runs the full enrichment pipeline for a single book and returns a flat
// "result" object that maps 1:1 onto a CSV row. Each AI call is independent
// and isolated by try/catch — a failure in DNA shouldn't kill the description
// step. The CSV row records exactly which steps ran, so the push side can
// reason about partial results.
//
// The shape of `book` is what `absItemToBook()` produces. The shape of the
// returned object is documented in csvStore.js (CSV_COLUMNS).

import { config } from '../config.js';
import { callAI, parseAIJson } from './aiClient.js';
import {
  buildClassificationPrompt,
  buildDnaPrompt,
  buildDescriptionPrompt,
  SYSTEM_PROMPT,
  BOOK_DNA_SYSTEM_PROMPT,
} from './prompts.js';

// ============================================================================
// DNA → tags conversion (verbatim port of original convertDnaToTags)
// ============================================================================
function convertDnaToTags(dna) {
  const tags = [];
  if (!dna || typeof dna !== 'object') return tags;
  const push = (k, v) => v != null && tags.push(`dna:${k}:${v}`);
  push('length', dna.length);
  push('pacing', dna.pacing);
  push('structure', dna.structure);
  push('pov', dna.pov);
  push('series-position', dna.series_position);
  push('pub-era', dna.pub_era);
  push('setting', dna.setting);
  push('ending', dna.ending_type);
  push('opening-energy', dna.opening_energy);
  push('ending-energy', dna.ending_energy);
  push('humor', dna.humor_type);
  push('stakes', dna.stakes_level);
  push('protagonist', dna.protagonist_count);
  push('prose', dna.prose_style);
  push('series-dependency', dna.series_dependency);
  push('production', dna.production);
  if (dna.narrator_performance) {
    const arr = Array.isArray(dna.narrator_performance)
      ? dna.narrator_performance
      : [dna.narrator_performance];
    arr.forEach((p) => tags.push(`dna:narrator-performance:${p}`));
  }
  if (dna.audio_friendliness != null) tags.push(`dna:audio-friendliness:${dna.audio_friendliness}`);
  if (dna.re_listen_value != null) tags.push(`dna:re-listen-value:${dna.re_listen_value}`);
  if (dna.violence_level != null) tags.push(`dna:violence-level:${dna.violence_level}`);
  if (dna.intimacy_level != null) tags.push(`dna:intimacy-level:${dna.intimacy_level}`);
  (dna.tropes || []).forEach((t) => tags.push(`dna:trope:${t}`));
  (dna.themes || []).forEach((t) => tags.push(`dna:theme:${t}`));
  if (dna.relationship_focus) {
    const arr = Array.isArray(dna.relationship_focus) ? dna.relationship_focus : [dna.relationship_focus];
    arr.forEach((r) => tags.push(`dna:relationship:${r}`));
  }
  (dna.shelves || []).forEach((s) => tags.push(`dna:shelf:${s}`));
  (dna.comp_authors || []).forEach((a) => tags.push(`dna:comp-author:${a}`));
  (dna.comp_vibes || []).forEach((v) => tags.push(`dna:comp-vibe:${v}`));
  (dna.spectrums || []).forEach((s) => {
    if (s.dimension != null && s.value != null) tags.push(`dna:spectrum:${s.dimension}:${s.value}`);
  });
  (dna.moods || []).forEach((m) => {
    if (m.mood && m.intensity != null) tags.push(`dna:mood:${m.mood}:${m.intensity}`);
  });
  return tags;
}

// Map AI structured age_rating into ABS-style age tags.
function ageRatingToTags(ageRating) {
  const out = [];
  if (!ageRating || typeof ageRating !== 'object') return out;
  out.push(ageRating.intended_for_kids ? 'for-kids' : 'not-for-kids');
  const catMap = {
    "Children's 0-2": 'age-childrens',
    "Children's 3-5": 'age-childrens',
    "Children's 6-8": 'age-childrens',
    "Children's 9-12": 'age-childrens',
    'Teen 13-17': 'age-teens',
    'Young Adult': 'age-young-adult',
    Adult: 'age-adult',
    'Middle Grade': 'age-middle-grade',
  };
  if (catMap[ageRating.age_category]) out.push(catMap[ageRating.age_category]);
  const rMap = { G: 'rated-g', PG: 'rated-pg', 'PG-13': 'rated-pg13', R: 'rated-r' };
  if (rMap[ageRating.content_rating]) out.push(rMap[ageRating.content_rating]);
  return out;
}

/**
 * Run the enrichment pipeline for one book.
 *
 * @param {object} book - flat book shape from absItemToBook()
 * @returns {Promise<object>} CSV row data (see csvStore.js for column list)
 */
export async function enrichOne(book) {
  const result = {
    abs_id: book.abs_id,
    original_title: book.title,
    original_author: book.author,
    original_series: book.series || '',
    original_sequence: book.sequence ?? '',

    // Filled in below.
    genres: [],
    tags: [],
    themes: [],
    tropes: [],
    age_category: '',
    content_rating: '',
    intended_for_kids: '',
    description: book.description || '',
    description_action: '',
    dna_json: '',

    steps_run: [],
    steps_failed: [],
    errors: [],
    enriched_at: new Date().toISOString(),
    ai_provider: config.ai.provider,
    ai_model: config.ai.model,
  };

  // -------- Classification (genres / tags / age / themes / tropes) --------
  let classification = null;
  if (config.behavior.runClassification) {
    try {
      const prompt = buildClassificationPrompt(book);
      const raw = await callAI(SYSTEM_PROMPT, prompt, config.ai.maxTokensClassify);
      classification = parseAIJson(raw);
      result.genres = Array.isArray(classification.genres) ? classification.genres : [];
      result.tags = Array.isArray(classification.tags) ? classification.tags : [];
      result.themes = Array.isArray(classification.themes) ? classification.themes : [];
      result.tropes = Array.isArray(classification.tropes) ? classification.tropes : [];
      const ar = classification.age_rating || {};
      result.age_category = ar.age_category || '';
      result.content_rating = ar.content_rating || '';
      result.intended_for_kids =
        ar.intended_for_kids === true ? 'true' : ar.intended_for_kids === false ? 'false' : '';
      result.steps_run.push('classification');
    } catch (e) {
      result.steps_failed.push('classification');
      result.errors.push(`classification: ${e.message}`);
    }
  }

  // -------- DNA fingerprint --------
  if (config.behavior.runDna) {
    try {
      const prompt = buildDnaPrompt(book);
      const raw = await callAI(BOOK_DNA_SYSTEM_PROMPT, prompt, config.ai.maxTokensDna);
      const dna = parseAIJson(raw);
      result.dna_json = JSON.stringify(dna);
      // Merge dna-derived tags + age tags into the tag list.
      const dnaTags = convertDnaToTags(dna);
      const ageTags = ageRatingToTags(classification?.age_rating);
      result.tags = Array.from(new Set([...(result.tags || []), ...dnaTags, ...ageTags]));
      result.steps_run.push('dna');
    } catch (e) {
      result.steps_failed.push('dna');
      result.errors.push(`dna: ${e.message}`);
    }
  } else if (classification?.age_rating) {
    // Even without DNA we still fold in age tags from classification.
    result.tags = Array.from(
      new Set([...(result.tags || []), ...ageRatingToTags(classification.age_rating)])
    );
  }

  // -------- Description --------
  if (config.behavior.runDescription) {
    try {
      const prompt = buildDescriptionPrompt(book);
      const raw = await callAI(SYSTEM_PROMPT, prompt, config.ai.maxTokensDescription);
      const desc = parseAIJson(raw);
      if (desc.description) {
        result.description = desc.description;
        result.description_action = desc.action || 'rewritten';
      }
      result.steps_run.push('description');
    } catch (e) {
      result.steps_failed.push('description');
      result.errors.push(`description: ${e.message}`);
    }
  }

  return result;
}
