# Кадр

Поиск и предпросмотр видео, загрузка в медиатеку и просмотр сохранённых видео.

## Локальный запуск

Понадобятся Node.js 24, Bun для установки зависимостей и FFmpeg для обработки видео.

```sh
bun install --frozen-lockfile
cp .env.example .env
npm run dev
```

Приложение открывается на `http://localhost:3000`. Прямой поиск доступен без API-ключей. Для глубокого поиска через GigaChat укажите `GIGACHAT_AUTH_KEY` и `GIGACHAT_SCOPE`. Репозиторий включает сертификаты Минцифры. Путь к другому PEM-файлу можно указать в `GIGACHAT_CA_FILE`. Сертификаты доступны в [документации GigaChat](https://developers.sber.ru/docs/ru/gigachat/certificates). Для режимов Gemini заполните `GEMINI_API_KEY`.

## Сборка и проверки

```sh
npm run lint
npm test
npm run build
npm start
```

Файлы медиатеки и кэш хранятся в `data/`. Для другого каталога задайте `KADR_DATA_DIR`. Чтобы изменить лимит медиатеки, задайте `KADR_MEDIA_LIMIT_GIB` при сборке и при запуске сервера.
