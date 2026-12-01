import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildClarifiedQueryContext,
  buildGigaChatDialogueMessages,
  deriveEffectiveClarifiedReconQuery,
  detectExplicitContentTypeOverride,
  isBroadOrAmbiguousQuery,
  isGenericEncyclopediaTitle,
  parseGigaChatClarification,
  parseGigaChatTitleSuggestions,
} from './searchDiscovery.ts';

test('isGenericEncyclopediaTitle rejects Wikipedia site pages and broad category nouns', () => {
  assert.equal(isGenericEncyclopediaTitle('Кинопоиск - Википедия'), true);
  assert.equal(isGenericEncyclopediaTitle('Геймеры - Википедия'), true);
  assert.equal(isGenericEncyclopediaTitle('Дорама'), true);
  assert.equal(isGenericEncyclopediaTitle('Список лучших дорам'), true);
  assert.equal(isGenericEncyclopediaTitle('Влюбиться в твою улыбку'), false);
  assert.equal(isGenericEncyclopediaTitle('Аватар короля'), false);
});

test('isBroadOrAmbiguousQuery detects thematic/genre/descriptive queries without triggering on exact titles', () => {
  assert.equal(isBroadOrAmbiguousQuery('дорама про геймеров'), true);
  assert.equal(isBroadOrAmbiguousQuery('аниме про повара в другом мире'), true);
  assert.equal(isBroadOrAmbiguousQuery('подскажи фильм про космос'), true);
  assert.equal(isBroadOrAmbiguousQuery('корейский сериал про врачей'), true);
  assert.equal(isBroadOrAmbiguousQuery('Финес и Ферб'), false);
  assert.equal(isBroadOrAmbiguousQuery('Монолог фармацевта 1 сезон'), false);
  assert.equal(isBroadOrAmbiguousQuery('Шрек'), false);
});

test('parseGigaChatTitleSuggestions filters generic junk, deduplicates, and preserves metadata', () => {
  const parsed = parseGigaChatTitleSuggestions(
    [
      {
        title: 'Геймеры - Википедия',
        description: 'Статья в Википедии',
      },
      {
        title: '«Влюбиться в твою улыбку»',
        originalTitle: 'Falling Into Your Smile',
        contentType: 'дорама',
        year: 2021,
        country: 'Китай',
        episodesInfo: '31 серия',
        description: 'Талантливая геймерша попадает в мужскую киберспортивную команду.',
        matchReason: 'Киберспорт + романтика',
        searchQuery: 'Влюбиться в твою улыбку дорама',
      },
      {
        title: 'Влюбиться в твою улыбку',
        description: 'Дубликат',
      },
      {
        title: 'Аватар короля',
        originalTitle: "The King's Avatar",
        contentType: 'series',
        year: '2019',
        country: 'Китай',
        episodesInfo: '40 серий',
        description: 'Легендарный про-игрок возвращается в игру с нуля.',
      },
    ],
    'series',
  );

  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].title, 'Влюбиться в твою улыбку');
  assert.equal(parsed[0].originalTitle, 'Falling Into Your Smile');
  assert.equal(parsed[0].contentType, 'series');
  assert.equal(parsed[0].year, '2021');
  assert.equal(parsed[0].country, 'Китай');
  assert.equal(parsed[0].searchQuery, 'Влюбиться в твою улыбку дорама');
  assert.equal(parsed[1].title, 'Аватар короля');
  assert.equal(parsed[1].searchQuery, 'Аватар короля');
});

test('parseGigaChatClarification parses question, deduplicated options, and free-text flag', () => {
  const c = parseGigaChatClarification({
    question: 'Какая дорама про геймеров вам ближе?',
    options: [
      { label: 'Киберспорт и турниры', answer: 'Про киберспорт и командные турниры' },
      { label: 'Киберспорт и турниры', answer: 'Дубликат' },
      'Романтика и онлайн-игры',
      { label: 'Корейская фантастика / VR', answer: 'Корейская дорама про VR-игру', hint: 'Например, Альгамбра' },
    ],
  });

  assert.ok(c);
  assert.equal(c.question, 'Какая дорама про геймеров вам ближе?');
  assert.equal(c.options.length, 3);
  assert.equal(c.options[0].answer, 'Про киберспорт и командные турниры');
  assert.equal(c.options[1].label, 'Романтика и онлайн-игры');
  assert.equal(c.options[2].hint, 'Например, Альгамбра');
  assert.equal(c.allowFreeText, true);

  assert.equal(parseGigaChatClarification({ question: 'ок' }), undefined);
});

test('buildClarifiedQueryContext appends user answers cleanly', () => {
  assert.equal(buildClarifiedQueryContext('дорама про геймеров', []), 'дорама про геймеров');
  assert.equal(
    buildClarifiedQueryContext('дорама про геймеров', [
      { question: 'Страна?', answer: 'Китайская' },
      { question: 'Жанр?', answer: 'Киберспорт и романтика' },
    ]),
    'дорама про геймеров (Китайская, Киберспорт и романтика)',
  );
});

test('detectExplicitContentTypeOverride respects positive requests and negations', () => {
  assert.equal(detectExplicitContentTypeOverride('нет, хочу аниме Аватар короля'), 'anime');
  assert.equal(detectExplicitContentTypeOverride('не аниме, а китайская дорама'), 'series');
  assert.equal(detectExplicitContentTypeOverride('покажи именно полнометражный фильм'), 'movie');
  assert.equal(detectExplicitContentTypeOverride('нужен мультсериал'), 'cartoon');
  assert.equal(detectExplicitContentTypeOverride('с русской озвучкой SoftBox'), undefined);
});

test('deriveEffectiveClarifiedReconQuery pivots cleanly without clinging to stale format or year', () => {
  assert.equal(
    deriveEffectiveClarifiedReconQuery('дорама про геймеров', [
      { question: 'Формат?', answer: 'нет, хочу аниме Аватар короля 2017' },
    ]),
    'аниме Аватар короля 2017',
  );
  assert.equal(
    deriveEffectiveClarifiedReconQuery('Киберкраш 2024 дорама', [
      { question: 'Уточнение', answer: 'аниме' },
    ]),
    'Киберкраш аниме',
  );
  assert.equal(
    deriveEffectiveClarifiedReconQuery('дорама про геймеров', [
      { question: 'Сюжет?', answer: 'китайская с девушкой в команде' },
    ]),
    'дорама про геймеров китайская с девушкой в команде',
  );
});

test('buildGigaChatDialogueMessages emits strictly alternating user/assistant messages with prior shown context', () => {
  const single = buildGigaChatDialogueMessages({
    query: 'дорама про геймеров',
    scopeHint: 'любой контент',
    clarifications: [],
    latestReconBlock: 'Факты: тест',
  });
  assert.equal(single.length, 1);
  assert.equal(single[0].role, 'user');
  assert.match(single[0].content, /Факты: тест/);

  const multi = buildGigaChatDialogueMessages({
    query: 'дорама про геймеров',
    scopeHint: 'любой контент',
    clarifications: [
      {
        question: 'Китай или Корея?',
        answer: 'Китайская про киберспорт',
        assistantSummary: 'Предложены популярные дорамы про игры.',
        shownTitles: ['Влюбиться в твою улыбку', 'Аватар короля'],
        shownVideoTitles: ['Влюбиться в твою улыбку 1 серия'],
        contentType: 'series',
      },
      {
        question: 'Нужна романтика?',
        answer: 'Без романтики, больше про команду и турниры',
        shownTitles: ['Влюбиться в твою улыбку'],
      },
    ],
    latestReconBlock: 'Досье: Аватар короля (2019)',
  });

  // 1 initial user + 2 * 2 turns = 5 strictly alternating messages
  assert.equal(multi.length, 5);
  assert.deepEqual(
    multi.map((m) => m.role),
    ['user', 'assistant', 'user', 'assistant', 'user'],
  );
  assert.match(multi[1].content, /Влюбиться в твою улыбку, Аватар короля/);
  assert.match(multi[1].content, /Влюбиться в твою улыбку 1 серия/);
  assert.match(multi[1].content, /Китай или Корея/);
  assert.match(multi[2].content, /Китайская про киберспорт/);
  assert.match(multi[4].content, /Без романтики, больше про команду и турниры/);
  assert.match(multi[4].content, /Досье: Аватар короля/);
});
