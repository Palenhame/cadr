import test from 'node:test';
import assert from 'node:assert/strict';
import {
  dedupeDiscoveryCards,
  mergeDiscoverySecondaryPool,
  normalizeDiscoveryTitleKey,
  parseDiscoveryModelOutput,
  shouldTriggerDiscoveryMode,
  stripDuplicateQuestionFromMessage,
} from './discoveryChat';
import type { DiscoveryTitleCard } from './types';

function makeCard(
  title: string,
  tier: 'top' | 'secondary' = 'secondary',
  originalTitle?: string,
): DiscoveryTitleCard {
  return {
    id: `card_${title}`,
    title,
    originalTitle,
    contentType: 'movie',
    description: 'Описание тайтла',
    frames: [],
    searchQuery: title,
    tier,
    caveat: tier === 'secondary' ? 'Запасной вариант' : undefined,
  };
}

test('shouldTriggerDiscoveryMode triggers on open-ended requests and skips concrete titles/seasons/URLs', () => {
  assert.equal(shouldTriggerDiscoveryMode('что посмотреть вечером из фантастики'), true);
  assert.equal(shouldTriggerDiscoveryMode('посоветуй лёгкую комедию'), true);
  assert.equal(shouldTriggerDiscoveryMode('похожее на Интерстеллар'), true);
  assert.equal(shouldTriggerDiscoveryMode('фантастика на вечер'), true);

  assert.equal(shouldTriggerDiscoveryMode('Интерстеллар'), false);
  assert.equal(shouldTriggerDiscoveryMode('Шрек 2'), false);
  assert.equal(shouldTriggerDiscoveryMode('Монолог фармацевта 1 сезон'), false);
  assert.equal(shouldTriggerDiscoveryMode('Магическая битва 2 сезон 5 серия'), false);
  assert.equal(shouldTriggerDiscoveryMode('https://vk.com/video-123_456'), false);
});

test('normalizeDiscoveryTitleKey collapses year, season, quotes, and format suffixes', () => {
  const k1 = normalizeDiscoveryTitleKey('Начало (2010)');
  const k2 = normalizeDiscoveryTitleKey('«Начало» — фильм');
  const k3 = normalizeDiscoveryTitleKey('Начало');
  assert.equal(k1, k2);
  assert.equal(k2, k3);

  const s1 = normalizeDiscoveryTitleKey('Тьма 1 сезон');
  const s2 = normalizeDiscoveryTitleKey('Сериал Тьма (2017–2020)');
  assert.equal(s1, s2);
});

test('dedupeDiscoveryCards enforces strictly <= 1 card per unique title across RU and originalTitle', () => {
  const cards = [
    makeCard('Начало', 'secondary', 'Inception'),
    makeCard('Начало (2010)', 'secondary'),
    makeCard('Inception', 'secondary'),
    makeCard('Прибытие', 'secondary', 'Arrival'),
  ];
  const deduped = dedupeDiscoveryCards(cards);
  assert.equal(deduped.length, 2);
  assert.deepEqual(
    deduped.map((c) => c.title),
    ['Начало', 'Прибытие'],
  );
});

test('mergeDiscoverySecondaryPool guarantees <= 1 card per title and removes promoted top picks', () => {
  const existing = [
    makeCard('Прибытие', 'secondary', 'Arrival'),
    makeCard('Грань будущего', 'secondary', 'Edge of Tomorrow'),
  ];
  const newlySuggested = [
    makeCard('Грань будущего (2014)', 'secondary'),
    makeCard('Луна 2112', 'secondary', 'Moon'),
  ];
  // Suppose "Прибытие" was promoted to topPicks in chat
  const allTopPicks = [makeCard('Прибытие', 'top', 'Arrival')];

  const merged = mergeDiscoverySecondaryPool(existing, newlySuggested, allTopPicks);
  assert.deepEqual(
    merged.map((c) => c.title),
    ['Грань будущего (2014)', 'Луна 2112'],
  );
  assert.equal(merged.every((c) => c.tier === 'secondary'), true);
});

test('parseDiscoveryModelOutput strips fences, assigns caveats, and guarantees disjoint top and secondary picks', () => {
  const raw = [
    '```json',
    JSON.stringify({
      assistantMessage: 'Вот сильные варианты под ваш запрос. Хотите помрачнее?',
      question: 'Хотите что-то более мрачное или лёгкое?',
      options: [
        { label: 'Помрачнее', answer: 'Хочу более мрачную атмосферу' },
        { label: 'Полегче', answer: 'Хочу более лёгкий тон' },
      ],
      topPicks: [
        { title: 'Прибытие', originalTitle: 'Arrival', year: 2016, contentType: 'movie', description: 'Лингвистика и контакт.' },
        { title: 'Прибытие (2016)', contentType: 'movie', description: 'Дубликат.' },
        { title: 'Бегущий по лезвию 2049', year: 2017, contentType: 'movie', description: 'Нео-нуар.' },
      ],
      secondaryPicks: [
        { title: 'Arrival', contentType: 'movie', description: 'Пересечение с топом.' },
        { title: 'Пекло', year: 2007, contentType: 'movie', description: 'Миссия к Солнцу.' },
        { title: 'Пекло — фильм', contentType: 'movie', description: 'Дубль запасного.' },
        { title: 'Гаттака', year: 1997, contentType: 'movie', description: 'Генетика и мечта.', caveat: 'Более камерный темп' },
      ],
    }),
    '```',
  ].join('\n');

  const parsed = parseDiscoveryModelOutput(raw, 'movie');
  assert.equal(parsed.assistantMessage, 'Вот сильные варианты под ваш запрос.');
  assert.equal(parsed.topPicks.length, 2);
  assert.equal(parsed.secondaryPicks.length, 2);
  assert.deepEqual(
    parsed.secondaryPicks.map((c) => c.title),
    ['Пекло', 'Гаттака'],
  );
  assert.equal(parsed.secondaryPicks[0].caveat?.includes('Запасной'), true);
  assert.equal(parsed.secondaryPicks[1].caveat, 'Более камерный темп');
  assert.equal(parsed.options.length, 2);
});

test('stripDuplicateQuestionFromMessage keeps single sentences intact and strips redundant trailing questions', () => {
  assert.equal(
    stripDuplicateQuestionFromMessage(
      'Собрал сильные детективы без клише. Что ближе по темпу?',
      'Какой темп вам ближе?',
    ),
    'Собрал сильные детективы без клише.',
  );
  assert.equal(
    stripDuplicateQuestionFromMessage('Что именно вам ближе?', 'Какой темп?'),
    'Что именно вам ближе?',
  );
});
