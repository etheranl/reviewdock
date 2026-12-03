<div align="center">
  <img src="../assets/icon.png" alt="ReviewDock" width="88" height="88" />
  <h1>ReviewDock</h1>
  <p><strong>Bancada multiagente de revisão de código para o Orca</strong></p>
  <p>
    <a href="../README.md">English</a> ·
    <a href="README.zh-CN.md">简体中文</a> ·
    <a href="README.zh-TW.md">繁體中文</a> ·
    <a href="README.ja.md">日本語</a> ·
    <a href="README.ko.md">한국어</a> ·
    <a href="README.es.md">Español</a> ·
    <a href="README.fr.md">Français</a> ·
    <strong>Português</strong> ·
    <a href="README.ru.md">Русский</a> ·
    <a href="README.tr.md">Türkçe</a> ·
    <a href="README.de.md">Deutsch</a>
  </p>
  <p>
    <a href="https://orca.dev/plugins/etheranl/reviewdock">Página do plugin no Orca</a> ·
    <a href="../CHANGELOG.md">Registro de alterações</a> ·
    <a href="../LICENSE">Licença MIT</a>
  </p>
  <img src="../assets/cover.png" alt="Capa do ReviewDock" width="100%" />
</div>

---

**ReviewDock** é uma bancada *local-first* na barra lateral e de status do [Orca](https://orca.dev). Escolha de 1 a N revisores entre 8 agentes de IA, ajuste modelos e esforço em um só lugar, aplique um limite máximo de rodadas e dispare auditorias paralelas somente leitura no workspace em foco — sem chamadas externas, sem proxies e alinhado automaticamente ao idioma e tema do Orca.

## Início rápido

1. **Instale o ReviewDock**:
   - **CLI**:
     ```bash
     orca plugin install etheranl/reviewdock
     ```
   - **Interface do Orca**: abra **Settings → Plugins → Add plugin → From a Git URL…** e informe `https://github.com/etheranl/reviewdock` (ou instale pela [Página do plugin no Orca](https://orca.dev/plugins/etheranl/reviewdock)).
   *(Antes de ativar um plugin com código, o Orca mostra as permissões exatas e pede confirmação com `--approve <fingerprint>`.)*
2. **Abra o painel**: clique em `ReviewDock` na barra de status (ou execute `ReviewDock: Toggle Panel`).
3. **Monte sua equipe**: escolha uma predefinição (`Rápido` / `Equilibrado` / `Profundo`) ou personalize modelos, nível e revisores.
4. **Inicie uma revisão**:
   - Clique em **Iniciar** para executar em paralelo todos os revisores selecionados (incluindo **Codex**) no workspace em foco, salvando relatórios independentes em `~/.orca/cr-reports/`.
   - *(Opcional)* Digite `/cr` no chat do projeto (com [`skills/cr/SKILL.md`](../skills/cr/SKILL.md) instalada) para um ciclo automático multi-rodadas **revisão → correção → reverificação**.

## Principais recursos

- **Reuso do chat ativo e orquestração nativa do Orca (0 abas extras)**: Reaproveita seu chat nativo aberto mais ativo (`orca agent send`, Orca `1.4.287+`) ou terminal de agente em foco e dispara todos os 8 revisores (incluindo **Codex** e **Devin**) nativamente via **Orca Orchestration** (`orca orchestration worker-start`). O Orca libera automaticamente os workers concluídos mantendo sua conversa intacta (fallback suave para 1 coordenador em versões antigas).
- **Escopo em 4 níveis e prévia ao vivo**: Escolha **Auto** (padrão), **Não commitado**, **Branch** ou **Último commit** com prévia instantânea do intervalo Git. O modo **Auto** resolve `main` limpo para `HEAD~1..HEAD` de forma uniforme entre todos os revisores.
- **Leitor Markdown integrado ao Orca**: Clique em **Resumo**, **Relatórios** ou em qualquer revisor concluído para ler `review-summary.md`, relatórios individuais, correções e `HISTORY.md` direto no painel com abas e saltos clicáveis `file:line`.
- **Deduplicação entre agentes e salto para linha**: analisa JSON estruturado `reviewdock-findings` (com fallback Markdown), mescla achados repetidos com selo de consenso (`2x`) e abre `file:line` diretamente no editor do Orca com um clique.
- **8 agentes de IA com descoberta local**: suporta **Codex**, **Devin** (seletor em 3 etapas Provedor → Família → Nível sem Fusion, hook opcional `DEVIN_MODEL`), **Antigravity**, **Cursor**, **Claude**, **Pi**, **MiMo Code** e **OpenCode**, lendo caches locais no macOS, Linux e Windows.
- **Inglês como base, segue os 11 idiomas do Orca**: usa inglês por padrão e acompanha automaticamente `uiLanguage` (`en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`) no painel, barra de status, comandos e idioma dos relatórios gerados (`REVIEWDOCK_UI_LOCALE` suportado).
- **Gate de qualidade por rodadas**: configure `maxRounds` (`1–20`) e **Aprovar no limite** de forma independente. Achados **Medium / High** pendentes sempre bloqueiam; no limite sem Medium/High, a opção ativada lista notas baixas sem bloquear.
- **Progresso ao vivo, sincronização de rodadas e controle Parar**: acompanha atividade em streaming, rodada e totais `Alto / Médio / Baixo` tanto no painel quanto em rodadas `/cr` no chat. **Parar** interrompe imediatamente preservando os defeitos já capturados; **Limpar** redefine revisores e status juntos.
- **Correção direta, guardrails de convergência anti-ping-pong e desfazer patch em um clique (desativada por padrão)**: somente leitura por padrão; proíbe sempre `git commit`, `push` ou troca de branch. No modo orquestrado, **apenas a conversa original / coordenador aplica correções mínimas em todas as rodadas** enquanto revisores em segundo plano ficam em somente leitura (eliminando ping-pong A↔B); apenas defeitos objetivos **Altos / Médios** acionam correções. A partir da segunda rodada, os revisores verificam as correções anteriores e procuram regressões. Se havia problemas bloqueantes na rodada anterior e a quantidade se mantém ou aumenta, a correção automática é pausada (`Pausado · decidir`). Nesse caso, se um problema bloqueante afeta um arquivo corrigido na rodada anterior, o motivo indicado é oscilação. O botão **Desfazer** exige um espaço de trabalho Git e um patch salvo (`fix-<agent>.patch`).
- **Histórico persistente conciso**: grava automaticamente `review-summary.md`, `LATEST-SUMMARY.md` e `HISTORY.md` em `~/.orca/cr-reports/` (sem sujar o repositório Git) para nunca perder contexto.
- **UI nativa e segurança local**: tokens `--orca-*` claro/escuro, reordenação por arraste e teclado (`↑`/`↓`/`←`/`→`), isolamento estrito de diretórios locais, registro idempotente e gravação fail-closed com `.lock` + SHA-256 em `~/.orca/cr-models.json`. Sem CDNs, sem telemetria, sem proxies.

## Capturas de tela

<p align="center">
  <img src="../assets/screenshot-dark.png" alt="ReviewDock Tema escuro" width="49%" />
  <img src="../assets/screenshot-light.png" alt="ReviewDock Tema claro" width="49%" />
</p>

## Agentes suportados e capacidades

| Agente | Canal direto | Modelo | Raciocínio | Velocidade | Notas |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | `orca orchestration` / `agent launch` | ✅ | ✅ | — | Detectado no catálogo local do Orca; Fast segue o cliente |
| **Devin** | `orca orchestration` / `agent launch` | ✅ | Via ID modelo | ✅ | Define `DEVIN_MODEL` automaticamente via hook `agent.launch.before` |
| **Antigravity** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | Descoberto no catálogo local do Orca |
| **Claude** | `orca orchestration` / `agent launch` | ✅ | ✅ | Via variante | Modo rápido independente segue o cliente |
| **Cursor** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | Suporta `auto` e IDs explícitos |
| **Pi** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | Mapeia esforço para `--thinking` |
| **OpenCode** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | Usa `default` ou ID explícito |
| **MiMo Code** | `orca orchestration` / `agent launch` | — | — | — | Modelo e velocidade seguem o cliente |

## Comandos e skill opcional `/cr`

Pesquise **ReviewDock** na paleta de comandos do Orca:
- `ReviewDock: Toggle Panel` — abre/fecha o painel lateral
- `ReviewDock: Start Workspace Review` — inicia revisão somente leitura no projeto ativo
- `ReviewDock: Cycle Review Preset` — alterna Rápido / Equilibrado / Profundo
- `ReviewDock: Refresh Model Catalog` — recarrega caches locais e idioma

Instale a skill `/cr` em uma linha (sem clonar o repositório):
```bash
mkdir -p ~/.agents/skills/cr
curl -fsSL https://raw.githubusercontent.com/etheranl/reviewdock/main/skills/cr/SKILL.md -o ~/.agents/skills/cr/SKILL.md
```

## Configuração e caminhos

| Caminho / Variável | Finalidade |
| --- | --- |
| `~/.orca/cr-models.json` | Configuração persistente (revisores, modelos/nível/velocidade, predefinições, ordem e política). |
| `~/.orca/cr-reports/<project>/<runId>/` | Diretório isolado por execução (`run-meta.json`, `spec-<agent>.md`, `<agent>-review.md`). |
| `REVIEWDOCK_UI_LOCALE` | Variável opcional (ex.: `pt`, `en`, `zh`, `ja`) para fixar um idioma. |

## Permissões e privacidade

Plugin `trusted-worker` com apenas duas permissões mínimas:
- `workspace:read` — lê o workspace em foco para revisar o projeto exato.
- `workspace:write` — abre ou fecha a barra lateral direita pela barra de status.

Ativar **Aplicar em novos terminais** no Devin apenas define `DEVIN_MODEL` em execuções oficiais do `devin`.

## Perguntas frequentes

- **Quando usar «Iniciar» vs. `/cr`?**  
  Clique em **Iniciar** na barra lateral para lançar todos os revisores selecionados (incluindo Codex) em paralelo com um clique. Digite `/cr` no chat do projeto (com a skill opcional) para um ciclo multi-rodadas automatizado **revisão → correção → reverificação**.
- **Como altero o idioma do painel e dos relatórios?**  
  O inglês é a base padrão e o ReviewDock segue automaticamente **Configurações do Orca → Idioma** nos 11 idiomas. Clique em atualizar no canto superior direito após trocar.
- **Um novo modelo no Orca ou Devin ainda não aparece.**  
  Clique no ícone de atualizar no canto superior direito (ou `ReviewDock: Refresh Model Catalog`).

## Desenvolvimento e testes

```bash
orca plugin validate .          # Validar manifesto, permissões e recursos
orca plugin test .              # Suíte completa isolada (inclui Chromium CSP DOM)
orca plugin dev watch .         # Recarregamento em tempo real no Orca
orca plugin release-entry . --json
```

## Licença

[MIT](../LICENSE) © [etheranl](https://github.com/etheranl)
