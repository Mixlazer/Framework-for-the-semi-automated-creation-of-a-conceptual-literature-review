# Revision

[Quick start](#quick-start) · [На русском](#ревизия) · [Releases](https://github.com/Mixlazer/Framework-for-the-semi-automated-creation-of-a-conceptual-literature-review/releases)

Revision is a framework for **semi-automated conceptual literature reviews**. You choose the papers. Revision uses their available full texts to identify key concepts, compare how authors use them, and link each definition to passages you can check.

## A review in four screens

*When do AI agents correct each other’s mistakes, and when do they spread them?* This example follows five selected papers from screening to a map of concepts. Select any screenshot to enlarge it.

| 1. Screen papers | 2. Explore citations |
| :--- | :--- |
| [![A paper card with options to include, exclude or defer the paper](docs/screenshots/selection-en.png)](docs/screenshots/selection-en.png) | [![Citation arrows and thematic links between five papers](docs/screenshots/publications-en.png)](docs/screenshots/publications-en.png) |
| **3. Check a definition against its source** | **4. Explore related concepts** |
| [![The definition of error propagation with a quotation and a link to the paper](docs/screenshots/review-en.png)](docs/screenshots/review-en.png) | [![Links between agent conformity, error propagation and unanimous error](docs/screenshots/concepts-en.png)](docs/screenshots/concepts-en.png) |

## Quick start

**Download** · [Windows](https://github.com/Mixlazer/Framework-for-the-semi-automated-creation-of-a-conceptual-literature-review/releases/download/v0.3.16/Revision-Setup-0.3.16-win-x64.exe) · [Linux](https://github.com/Mixlazer/Framework-for-the-semi-automated-creation-of-a-conceptual-literature-review/releases/download/v0.3.16/Revision-0.3.16-linux-x64.tar.gz) · [Android](https://github.com/Mixlazer/Framework-for-the-semi-automated-creation-of-a-conceptual-literature-review/releases/download/android-v0.3.16/Revision-0.3.16-android.apk)

1. **Start a project.** Select **New review**, enter a topic or research question, and choose a language.
2. **Set up a model.** On desktop, sign in to OpenCode or Codex CLI. On Android, add your provider’s API key. In project settings, choose a **Verification model** to generate the review. You can search public catalogs without a model.
3. **Choose your sources.** Start the search, open **More** on a paper card, and select **Include** for each paper you want to review.
4. **Build the review.** Open **Publications** to see which papers cite one another. Go to **Review** and select **Build review**. If a full text is missing, add it and rebuild.
5. **Check and export.** Open a concept, compare its definition with the cited passages, and explore the **Concept map**. Save the review as `index.md` (Markdown).

To run from source, use Python 3.11 or later. In the repository root, run `python -m review` and open [Revision in your browser](http://127.0.0.1:8765). External model providers receive the text they process and may charge for requests.

---

# Ревизия

[Краткая инструкция](#краткая-инструкция) · [English](#revision) · [Подробное руководство](docs/guide.ru.md)

«Ревизия» помогает подготовить **концептуальный обзор научной литературы**. Вы решаете, какие работы войдут в обзор. Программа изучает доступные полные тексты, выделяет ключевые понятия и сопоставляет их трактовки у разных авторов. Каждое определение можно сверить с цитатами из первоисточников.

## Как устроен обзор

*Когда ИИ-агенты исправляют ошибки друг друга, а когда повторяют их?* На снимках видно, как из пяти отобранных статей складывается обзор. Нажмите на снимок, чтобы увеличить его.

| 1. Отбор статей | 2. Граф публикаций |
| :--- | :--- |
| [![Карточка статьи и варианты решения об отборе](docs/screenshots/selection-ru.png)](docs/screenshots/selection-ru.png) | [![Цитирование и тематические связи между пятью публикациями](docs/screenshots/publications-ru.png)](docs/screenshots/publications-ru.png) |
| **3. Определение и цитата из статьи** | **4. Карта понятий** |
| [![Определение понятия «Распространение ошибки» и ссылка на источник](docs/screenshots/review-ru.png)](docs/screenshots/review-ru.png) | [![Связи между конформностью агентов, распространением ошибки и единогласной ошибкой](docs/screenshots/concepts-ru.png)](docs/screenshots/concepts-ru.png) |

## Краткая инструкция

**Скачать** · [Windows](https://github.com/Mixlazer/Framework-for-the-semi-automated-creation-of-a-conceptual-literature-review/releases/download/v0.3.16/Revision-Setup-0.3.16-win-x64.exe) · [Linux](https://github.com/Mixlazer/Framework-for-the-semi-automated-creation-of-a-conceptual-literature-review/releases/download/v0.3.16/Revision-0.3.16-linux-x64.tar.gz) · [Android](https://github.com/Mixlazer/Framework-for-the-semi-automated-creation-of-a-conceptual-literature-review/releases/download/android-v0.3.16/Revision-0.3.16-android.apk)

1. **Создайте проект.** Нажмите **«Новый обзор»**, укажите тему или сформулируйте исследовательский вопрос. Выберите язык.
2. **Настройте модель.** На компьютере войдите в OpenCode или Codex CLI, на Android укажите ключ API своего поставщика. Для сборки обзора выберите **«Модель проверки»** в настройках проекта. Искать статьи в открытых каталогах можно и без модели.
3. **Отберите статьи.** Запустите поиск. Чтобы узнать больше о работе, нажмите **«Подробнее»** на её карточке. Для каждой подходящей статьи выберите **«Включить»**.
4. **Соберите обзор.** На вкладке **«Публикации»** посмотрите, какие работы ссылаются друг на друга. Перейдите на вкладку **«Обзор»** и нажмите **«Собрать обзор»**. Если программе не удалось получить полный текст статьи, добавьте его и повторите сборку.
5. **Проверьте результат.** Сверьте определения с цитатами, изучите связи на **карте понятий** и сохраните обзор в файле `index.md` в формате Markdown.

Для запуска из исходников понадобится Python 3.11 или новее. Выполните `python -m review` в корне репозитория и откройте [приложение в браузере](http://127.0.0.1:8765). При работе с внешней моделью поставщик получает текст для анализа и может взимать плату за запросы.

[Установка и настройка](docs/guide.ru.md) · [Версия для Android](android/README.md) · [Презентация](presentation.pptx) · [Отчёт](report.pdf)
