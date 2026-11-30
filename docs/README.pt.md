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
    <a href="../CHANGELOG.md">Registro de alterações</a> ·
    <a href="../LICENSE">Licença MIT</a>
  </p>
  <img src="../assets/cover.png" alt="Capa do ReviewDock" width="100%" />
</div>

---

**ReviewDock** é um painel lateral e de barra de status *local-first* para o [Orca](https://orca.dev) que transforma revisões de código multiagente em um fluxo limpo e repetível. Selecione de 1 a N revisores entre 8 agentes de IA, ajuste modelos e esforço de raciocínio em um só lugar, aplique um limite máximo de rodadas e dispare auditorias paralelas somente leitura diretamente no workspace em foco — sem chamadas externas, sem proxies e totalmente alinhado aos idiomas e temas nativos do Orca.

## Início rápido

1. **Instale o ReviewDock** no Orca:
   ```bash
   orca plugin install etheranl/reviewdock
   ```
   *(Antes de ativar qualquer plugin com código, o Orca exibe exatamente as permissões solicitadas e o comando `--approve <fingerprint>` para confirmação.)*
2. **Abra o painel** clicando em `ReviewDock` na barra de status do Orca (ou executando `ReviewDock: Toggle Panel` na paleta de comandos).
3. **Configure sua equipe de revisão**: escolha uma predefinição (`Rápido` / `Equilibrado` / `Profundo`) ou personalize modelos, nível de raciocínio e revisores selecionados.
4. **Inicie uma revisão**:
   - Clique em **Iniciar** para uma auditoria imediata somente leitura de uma rodada no workspace em foco.
   - Clique em **Copiar /cr** e cole no chat do projeto (com [`skills/cr/SKILL.md`](../skills/cr/SKILL.md) instalada) para conduzir um ciclo completo multi-rodadas **revisão → correção → reverificação**, incluindo sessões coordenadas do Codex.

## Principais recursos

- **Revisão conjunta com seleção múltipla**: execute um único revisor principal ou combine 2–3+ agentes em paralelo (como Codex + Antigravity + Devin) sobre exatamente o mesmo diff, gravando relatórios Markdown isolados em `~/.orca/cr-reports/`.
- **8 agentes de IA com descoberta local de catálogo**:
  - Compatível com **Codex**, **Devin** (seletor em três etapas Provedor → Família de modelos → Nível de raciocínio, modelo único sem Fusion e opção **Aplicar em novos terminais** com `DEVIN_MODEL`), **Antigravity**, **Cursor**, **Claude**, **Pi**, **MiMo Code** e **OpenCode**.
  - Lê automaticamente os caches locais do Orca (`agent-model-catalog.db`) e Devin Desktop no macOS, Linux e Windows, com fallback integrado e atualização em um clique.
- **Segue o idioma nativo do Orca (11 idiomas)**:
  - Detecta automaticamente `uiLanguage` (`en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`) a partir do perfil do Orca e traduz o painel lateral e o tooltip da barra de status sem mistura de idiomas.
  - Usa o idioma do sistema quando o Orca está em `system`, e aceita `REVIEWDOCK_UI_LOCALE=<locale>` para definição manual.
- **Predefinições e interface nativa refinada**:
  - Predefinições **Rápido**, **Equilibrado** e **Profundo** sincronizam os 8 agentes em um clique preservando predefinições personalizadas em `~/.orca/cr-models.json`.
  - Arraste o cabeçalho dos cartões (ou use `↑` / `↓` / `←` / `→` na alça de arrasto) para reordenar agentes e movê-los entre **Agentes principais** e **Outros agentes**.
  - Adaptação nativa aos tokens `--orca-*` claro/escuro, `prefers-reduced-motion` e `prefers-reduced-transparency`.
- **Gate de qualidade por limite de rodadas**:
  - Defina `maxRounds` (`1–20`) e alterne **Aprovar no limite** de forma independente.
  - Qualquer achado **Medium / High** pendente sempre bloqueia. Ao atingir o limite sem achados Medium/High, ativar a opção lista notas baixas sem bloquear; desativá-la exige confirmação ou correção também para notas baixas.
- **Segurança e confiabilidade locais**:
  - **Isolamento estrito do workspace**: valida identidade e contenção realpath/symlink do workspace local, bloqueando `/`, `$HOME`, `/tmp`, `/var/folders` e diretórios de bots (compatível com Git worktrees e pastas sem Git).
  - **Registro idempotente e relatórios sem colisão**: acompanha o estado por agente para evitar duplicações em novas tentativas e salva cada execução em um diretório exclusivo.
  - **Persistência fail-closed**: grava `~/.orca/cr-models.json` com trava exclusiva `.lock`, verificação SHA-256 e renomeação atômica, sem sobrescrever silenciosamente arquivos corrompidos.
  - **100% offline e sem proxy**: sem CDNs externos, sem telemetria e sem injeção de `*_BASE_URL` ou OAuth.

## Agentes suportados e recursos de execução

| Agente | Canal direto | Modelo | Raciocínio | Velocidade | Notas |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | Sessão `/cr` no chat | ✅ | ✅ | — | Executado via sessão coordenadora no chat; o painel oferece `Copiar /cr` |
| **Devin** | CLI `devin -p` controlada | ✅ | Via ID do modelo | ✅ | Preserva confiança do workspace; hook opcional `DEVIN_MODEL` |
| **Antigravity** | `orca agent launch` | ✅ | ✅ | ✅ | Descoberto no catálogo local do Orca |
| **Claude** | `orca agent launch` | ✅ | ✅ | Via variante | Modo rápido independente segue o cliente Claude |
| **Cursor** | `orca agent launch` | ✅ | — | ✅ | Suporta `auto` e IDs explícitos |
| **Pi** | `orca agent launch` | ✅ | ✅ | ✅ | Mapeia esforço para `--thinking` do Pi |
| **OpenCode** | `orca agent launch` | ✅ | — | ✅ | Usa `default` ou ID explícito de modelo |
| **MiMo Code** | `orca agent launch` | — | — | — | Modelo e velocidade seguem o cliente MiMo Code |

## Comandos e skill opcional `/cr`

Abra a paleta de comandos do Orca e pesquise **ReviewDock**:
- `ReviewDock: Toggle Panel` — abre ou fecha o painel lateral (também ao clicar na barra de status)
- `ReviewDock: Start Workspace Review` — inicia uma revisão somente leitura no workspace em foco
- `ReviewDock: Cycle Review Preset` — alterna entre Rápido / Equilibrado / Profundo
- `ReviewDock: Refresh Model Catalog` — recarrega os caches locais do Orca/Devin e o idioma

Para habilitar a orquestração multi-rodadas `/cr` no chat:
```bash
mkdir -p ~/.agents/skills/cr
cp skills/cr/SKILL.md ~/.agents/skills/cr/SKILL.md
```

## Configuração e caminhos

| Caminho / Variável | Finalidade |
| --- | --- |
| `~/.orca/cr-models.json` | Configuração persistente do ReviewDock (revisores, modelos/nível/velocidade, predefinições, ordem e política de rodadas). |
| `~/.orca/cr-reports/<project>/<runId>/` | Diretório exclusivo por execução (`run-meta.json`, `spec-<agent>.md` e relatórios `<agent>-review.md`). |
| `REVIEWDOCK_UI_LOCALE` | Variável opcional (ex.: `pt`, `en`, `zh`, `ja`, `de`) para fixar um idioma específico. |

## Permissões e privacidade

ReviewDock roda como plugin Orca `trusted-worker` e solicita apenas duas permissões mínimas:
- `workspace:read` — lê a identidade do workspace em foco e a lista local para revisar exatamente o projeto ativo.
- `workspace:write` — abre ou fecha a barra lateral direita do Orca ao clicar na barra de status.

Ativar **Aplicar em novos terminais** no cartão Devin apenas define `DEVIN_MODEL` em execuções oficiais do `devin`, sem alterar configurações globais nem injetar proxies.

## Perguntas frequentes

- **Por que o Codex pede para colar `/cr` no chat do projeto?**  
  As revisões do Codex rodam em uma sessão coordenadora de chat para manter correções, novas rodadas e histórico vinculados ao workspace. O ReviewDock prepara o diretório e copia o comando exato com um clique.
- **Como altero o idioma do painel?**  
  O ReviewDock acompanha automaticamente **Configurações do Orca → Idioma** nos 11 idiomas nativos. Após trocar, clique no botão de atualizar no canto superior direito (ou reabra o painel).
- **Instalei um novo modelo no Orca ou Devin e ele ainda não aparece.**  
  Clique no ícone de atualizar no canto superior direito (ou execute `ReviewDock: Refresh Model Catalog`).

## Capturas de tela

<p align="center">
  <img src="../assets/screenshot-dark.png" alt="ReviewDock Tema escuro" width="49%" />
  <img src="../assets/screenshot-light.png" alt="ReviewDock Tema claro" width="49%" />
</p>

## Desenvolvimento e testes

```bash
# Validar manifesto, permissões, ícones, capa e capturas
orca plugin validate .

# Executar a suíte completa de testes isolados (inclui testes reais em Chromium CSP)
orca plugin test .

# Recarregamento em tempo real no Orca durante o desenvolvimento
orca plugin dev watch .

# Gerar entrada de catálogo a partir do HEAD
orca plugin release-entry . --json
```

## Licença

[MIT](../LICENSE) © [etheranl](https://github.com/etheranl)
