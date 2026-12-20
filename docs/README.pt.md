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
- **Perfis independentes por projeto / worktree (`workspaceProfiles`)**: Salva automaticamente revisores, modelos/nível/velocidade, predefinições, política e foco por worktree em `~/.orca/cr-models.json` sem sujar nenhum repositório Git. Resolução em 3 níveis (**sobrescrita do worktree atual → herança somente leitura do sibling mais recente do mesmo repo até editar/executar → padrão global**), com barra superior compacta para **Definir global** e **Restaurar padrão**.
- **Seletor de 2 modos (`Código` / `Arquitetura`)**: Alterne entre revisão de **Código** e revisão de **Arquitetura** e design técnico (salva por worktree com herança em 3 níveis). No modo **Arquitetura**, um repositório Git limpo nunca bloqueia a revisão (recorrendo à arquitetura do repo + proposta do chat), o chat coordenador reutilizado resume a proposta em `<reportDir>/proposal-brief.md` antes de disparar os revisores em paralelo, e **ambos os controles `autoFix` e `fixWithReviewer` são suportados** (modificação sensível ao alvo: edita código/docs com `fix-*.patch` desfazíveis em repositórios de código, ou revisa `proposal-brief.md` / `round-<r>/revised-proposal.md` em propostas de chat; somente `bot-home-readonly` permanece estritamente de 1 rodada somente leitura).
- **Suporte à área Orca Bots**: Inicie o ReviewDock diretamente de qualquer chat de Orca Bots para revisar a **conversa atual** sem seleção extra de destino (`bot-home-readonly`, estritamente de 1 rodada somente leitura; destila o contexto da conversa em `proposal-brief.md` protegendo `SOUL.md`, `MEMORY.md`, `bot.json` e todos os arquivos do Bot Home).
- **Escopo em 5 níveis e prévia ao vivo**: Escolha **Auto** (padrão), **Não commitado**, **Branch**, **Último commit** ou **Repo inteiro** (`Full repo`) com prévia em tempo real do escopo e do executor de correções. **Auto** resolve `main` limpo para `HEAD~1..HEAD`; **Full repo** audita pastas Git e não-Git ignorando automaticamente `.gitignore`, dependências, caches de build e binários.
- **Leitor Markdown integrado ao Orca**: Clique em **Resumo**, **Relatórios** ou em qualquer revisor concluído para ler `review-summary.md`, relatórios individuais, correções e `HISTORY.md` direto no painel com abas e saltos clicáveis `file:line`.
- **Livro por achado (`findings-ledger.json`), IDs estáveis `RD-NNN` e triagem no painel**: analisa JSON estruturado `reviewdock-findings` (com `evidence` opcional e fallback Markdown), atribui IDs determinísticos entre rodadas (`RD-001`, …) via `<reportDir>/findings-ledger.json` e o script síncrono `<reportDir>/prepare-triage.mjs`, sinaliza bloqueadores sem evidência (**Sem evidência**), rastreia três dimensões ortogonais (`validity`, `disposition`, `verification`) e selos de consenso (`2x`), e permite saltar para `file:line` ou decidir por item (**Corrigir / Rejeitar / Aceitar risco** com motivo opcional).
- **Curadoria completa opcional do Lead Reviewer e diagrama compacto ao vivo**: Designe um único **Lead Reviewer** opcional (`★ Lead`, persistido por worktree com herança em 3 níveis; limpo automaticamente ao desmarcar/remover; ignorado com 1 revisor) em qualquer cartão selecionado (incluindo slots extras como `codex__2`), com uma barra de pipeline ultracompacta ao vivo (`Revisores → [★ Lead →] Correção / Leitura`) no painel. O Lead participa da revisão independente da Rodada 1 (isolamento O8) e das revisões cruzadas, e depois executa uma **curadoria e confirmação final estritamente somente leitura** (reutilizando a sessão ativa com fallback preservando modelo/hooks): **mescla duplicados/sintomas** em causas raiz canônicas (`merged`/`mergedInto` com absorção de fontes e validação fail-closed de ciclos/alvos), **reordena por prioridade** (`#1`, `#2`, … no registro, resumo, painel e filas de correção), **audita no código-fonte** (incluindo auditoria do `git diff` / `fix-*.patch` na Rodada 2+ para barrar edições irracionais), **reclassifica severidades** (tanto elevações para auto-fix quanto rebaixamentos preservando `originalSeverity`) e **descarta falsos positivos e mudanças irracionais, superengenharias ou fora do escopo** (`rejectionCategory`), falhando fechado como `INCOMPLETE` se ausente/inválido; no modo Arquitetura gera a **Recomendação final de arquitetura confirmada pelo Lead** consolidada, priorizada e com seção explícita de **Propostas rejeitadas / descartadas**.
- **Slots paralelos multimodelo da mesma ferramenta (cópias `+`)**: Clique em `+` em qualquer cartão para criar slots extras por worktree (`<agent>__2`, até 4 instâncias por ferramenta / 12 slots extras no total), executando por exemplo **Antigravity** com **Claude Opus** e **Gemini** em paralelo com modelo/nível/velocidade independentes, relatórios separados (`<slotId>-review.md`) e consenso deduplicado `2x`. Múltiplos slots Devin com modelos diferentes são serializados automaticamente para evitar conflito em `DEVIN_MODEL`.
- **8 agentes de IA com descoberta local ao vivo (`z1:` Zstd + fallback Devin)**: suporta **Codex**, **Devin** (seletor em 3 etapas Provedor → Família → Nível sem Fusion, hook opcional `DEVIN_MODEL`, cache do Devin Desktop com fallback `orca-cache`), **Antigravity**, **Cursor**, **Claude**, **Pi**, **MiMo Code** e **OpenCode**, decodificando nativamente linhas `z1:` compactadas com Zstd em `agent-model-catalog.db` no macOS, Linux e Windows.
- **Inglês como base, segue os 11 idiomas do Orca**: usa inglês por padrão e acompanha automaticamente `uiLanguage` (`en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`) no painel, barra de status, comandos e idioma dos relatórios gerados (`REVIEWDOCK_UI_LOCALE` suportado).
- **Gate determinístico, verificação, cobertura e aprovação em um clique**: configure `maxRounds` (`1–5` no painel; valores salvos até `20` continuam válidos) e **Aprovar apenas Low** de forma independente (válido em todas as rodadas). Achados **Medium / High** sempre bloqueiam; relatórios não analisáveis e rodadas 2+ sem `reviewdock-verification` obrigatório falham em modo fechado (`INCOMPLETE`: `unparsedReport` / `missingVerification`, sem acionar indevidamente o disjuntor de convergência); auditorias **Full repo** rastreiam `reviewdock-coverage` e limitam aprovações incompletas a `PASS_WITH_NOTES`; bloqueadores descartados (`skipped`) ou em disputa ficam em `NEEDS_SIGN_OFF` (retiradas exigem evidência verificada) com barra **Aprovar**; triagem do usuário resulta em `PASS_WITH_NOTES` preservando todos os motivos; resumos de regressão exibem o progresso `n / N`, contagens reportadas/únicas confirmadas por revisor e o aviso de revisor único (`review-summary.md` é a fonte única do veredito).
- **Continuação manual — Correção `+1` com escrita E próxima rodada somente leitura com notas do proprietário (ambos os modos)**:
  - **Autocorreção com escrita (`autoFix = true`, Código e Arquitetura)**: o ReviewDock continua parando rigidamente em `maxRounds`. Quando uma execução com autocorreção habilitada termina ou pausa ainda com bloqueadores acionáveis **High / Medium** (respeitando triagem do usuário e curadoria do Lead; nunca em `bot-home-readonly`), o botão **Corrigir e revisar +1 rodada** (`cr.continueFixAndReReview`) estende em `+1` apenas o `maxRounds` **dessa execução** em `run-meta.json` sem alterar `~/.orca/cr-models.json`, preserva `runDir`, `findings-ledger.json` (`RD-NNN`, decisões do usuário, curadoria do Lead) e `fix-*.patch` para desfazer em LIFO, executa um único ciclo em `round-<N+1>/` e volta a parar.
  - **Pausa somente leitura e próxima rodada manual (`autoFix = false`, Código e Arquitetura)**: Após a rodada `r` concluir somente leitura sem modificar arquivos, o ReviewDock pausa para sua inspeção e exibe um campo compacto opcional de **nota do proprietário** + botão **Continuar para Rodada `r+1`** (`cr.continueNextRound`). Nunca altera `~/.orca/cr-models.json`, salva com segurança qualquer nota opcional (`<= 16 KiB`) em `round-<r+1>/owner-notes.md` (`0o600`, nunca injetada em comandos de shell), recatura o estado do workspace (incluindo edições manuais feitas durante a pausa), preserva `findings-ledger.json` (`RD-NNN` e decisões do usuário) e executa a rodada `r+1` somente leitura antes de pausar novamente (repetível `R1 → R2 → R3 → …`).
- **Reexecutar apenas revisores faltantes e concluir ao pular**: Quando uma rodada termina em `INCOMPLETE` ou `STOPPED`, **Reexecutar faltantes (n)** copia os relatórios válidos da mesma rodada (incluindo `proposal-brief.md`, contexto de convergência da rodada 2+, durações originais e suas decisões de triagem) para uma nova execução imutável e dispara **apenas** os revisores com falha, ausentes, não analisáveis, sem verificação ou com modelo alterado — com botão secundário **Reexecutar tudo**, selos **Mantido**, retorno automático à execução completa se o código mudar e **Concluir válidos** sem abrir sessões ao desmarcar revisores com falha.
- **Modelo unificado de Arquitetura em 1 rodada (`1 rodada = Independente + Revisão cruzada + Lead`)**: Cada revisor realiza independentemente uma revisão arquitetural completa sob a mesma rubrica unificada (sem divisão por lentes). Dentro de **UMA única rodada `r`**, execuções de Arquitetura com 2+ revisores executam **subfase `r.1` revisão independente paralela** (isolamento estrito O8) → **subfase `r.2` revisão cruzada intrarrodada paralela** (`<slotId>-cross-review.md`, lendo os relatórios `r.1` dos pares com isolamento O8 em `r.2` e reutilizando sessões ativas — nunca consumindo a Rodada 2!) → **subfase `r.3` curadoria e decisão do Lead** (quando há Lead; 1 revisor pula `r.2`/`r.3`). Com `autoFix = true`, as mudanças aprovadas (código/docs ou revisão de proposta) são aplicadas e a rodada `r+1` (completa `independente + cruzada + Lead`) as verifica até `maxRounds`; com `autoFix = false`, pausa após a rodada `r` para inspeção e continuação manual opcional (artefatos legados da v1.6.2 continuam 100% legíveis).
- **Controles separados de autocorreção e revisor, prévia ao vivo, anti-ping-pong e desfazer com patches por função**:
  - **Corrigir e re-revisar** (ligado por padrão em novas instalações; configs existentes com `false` explícito mantêm somente leitura na migração): permite **apenas que a conversa original reutilizada** aplique correções mínimas em workspaces Git, mantendo revisores em segundo plano estritamente somente leitura. Sem conversa reutilizável ou fora de Git, degrada para somente leitura (nunca deixa revisores editarem em silêncio) com prévia ao vivo logo abaixo.
  - Subcontrole **Permitir correção por revisor** (desligado por padrão; desabilitado preservando o estado salvo quando o principal está desligado): com `>= 2` revisores, executa primeiro uma auditoria paralela somente leitura e depois aciona de forma estritamente **sequencial** apenas os revisores que relataram bloqueios High/Medium confirmados (achados em consenso pertencem somente ao primeiro proponente; cada slot gera seu próprio `fix-reviewer-<slotId>.patch` isolado) antes da verificação de regressão na Rodada 2+; com um único revisor, permite autocorreção direta exibindo o aviso **“A correção não foi reavaliada de forma independente”**.
  - Nunca faz `git commit`, `push` ou troca de branch. Apenas defeitos objetivos **High / Medium** disparam correções; a partir da rodada 2 aplica verificação estrita de regressão e disjuntor de oscilação/não convergência (`Pausado · decidir`), com **Desfazer / Reaplicar** usando patches por função (`fix-origin.patch` / `fix-reviewer-<agent>.patch`, compatível com `fix-<agent>.patch`).
- **Convergência imediata ao parar, liberação de workers e limpeza nativa estrita**: **Parar** encadeia `orca orchestration worker-stop` + `worker-release` (e `--interrupt` para coordenadores em terminal focado), converge em tempo limitado, captura patches parciais para Desfazer e garante que relatórios interrompidos terminem em `STOPPED` (nunca falsamente `PASS`). Com **Fechar sub-sessões ao concluir** ativo (padrão), workers finalizados são liberados e limpos apenas por impressão digital multifator exclusiva do worker (`spec-<agent>.md`, `taskId` ou UUID não coordenador) — **Devin** remove sessões temporárias (`rm --force`), **Codex** apenas arquiva de forma recuperável (`codex archive <uuid>`) e sessões do coordenador/usuário ficam sempre preservadas. Desativado, envia `--keep-open` e ignora toda limpeza.
- **Histórico persistente conciso**: grava automaticamente `review-summary.md`, `LATEST-SUMMARY.md` e um histórico rotativo de 50 execuções `HISTORY.md` em `~/.orca/cr-reports/` (sem sujar o repositório Git) para nunca perder contexto.
- **UI nativa e segurança local**: tokens `--orca-*` claro/escuro, reordenação por arraste e teclado (`↑`/`↓`/`←`/`→`), isolamento estrito de diretórios locais, registro idempotente e gravação fail-closed com `.lock` + SHA-256 em `~/.orca/cr-models.json`. Sem CDNs, sem telemetria, sem proxies.

## Capturas de tela

<p align="center">
  <img src="../assets/screenshot-dark.png" alt="ReviewDock Tema escuro" width="49%" />
  <img src="../assets/screenshot-light.png" alt="ReviewDock Tema claro" width="49%" />
</p>

## Agentes suportados e capacidades

| Agente | Canal direto | Modelo | Raciocínio | Velocidade | Notas |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | `orca orchestration` / `agent launch` | ✅ | ✅ | Terminal CLI (`serviceTier`) | Detectado no catálogo local do Orca; Fast injeta `-c service_tier=priority` via `agent.launch.before` em execuções Terminal CLI (Chat nativo segue o cliente) |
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
- `ReviewDock: Refresh Model Catalog` — recarrega caches locais e idioma

Instale a skill `/cr` em uma linha (sem clonar o repositório):
```bash
mkdir -p ~/.agents/skills/cr
curl -fsSL https://raw.githubusercontent.com/etheranl/reviewdock/v1.6.2/skills/cr/SKILL.md -o ~/.agents/skills/cr/SKILL.md
```

## Configuração e caminhos

| Caminho / Variável | Finalidade |
| --- | --- |
| `~/.orca/cr-models.json` | Configuração persistente (padrões globais, `workspaceProfiles` por worktree com `leadReviewer`, `extraSlots` e foco independente, modelos/nível/velocidade, predefinições, ordem e política de rodadas/correção). |
| `~/.orca/cr-reports/<project>/<runId>/` | Diretório isolado por execução (`run-meta.json`, livro `findings-ledger.json`, script síncrono `prepare-triage.mjs`, `spec-<slotId>.md`, `<slotId>-review.md`, `review-summary.md` e patches por função `fix-origin.patch` / `fix-reviewer-<slotId>.patch`, compatível com `fix-<agent>.patch`). |
| `~/.orca/cr-reports/<project>/HISTORY.md` | Registro idempotente das últimas 50 execuções junto a `LATEST-SUMMARY.md` (nunca altera seu repositório Git). |
| `REVIEWDOCK_UI_LOCALE` | Variável opcional (ex.: `pt`, `en`, `zh`, `ja`) para fixar um idioma. |

## Permissões e privacidade

O ReviewDock roda como plugin `trusted-worker` do Orca e declara cinco permissões em `orca-plugin.json`:
- `workspace:read` — lê a identidade do workspace em foco e a lista de workspaces locais para revisar exatamente o projeto alvo.
- `workspace:write` — abre ou fecha a barra lateral direita do Orca pela barra de status e executa ações de interface como saltar para achados no editor.
- `agent:read` — consulta agentes e conversas ativas no workspace para reutilizar seu chat existente e acompanhar o progresso da revisão.
- `agent:launch` — inicia sessões coordenadoras ou agentes revisores nativamente pelo Orca.
- `terminal:send` — envia instruções de revisão e sinais de parada para terminais ou conversas de agentes em execução reutilizáveis.

### Fechamento automático de sub-revisões (ativado por padrão)
- Quando ativado, o ReviewDock libera workers concluídos, **exclui permanentemente** sessões correspondentes de sub-revisão do Devin CLI (`devin rm --force`) e **arquiva** de modo recuperável sessões correspondentes do Codex (`codex archive`, nunca chama `delete`).
- Para corresponder apenas a sub-revisores iniciados pelo próprio ReviewDock (estritamente por impressões digitais exclusivas do worker: `spec-<slotId>.md`, `taskId` e UUID da sessão do worker, nunca diretórios ou caminhos simples de relatório), o plugin faz leituras **locais somente leitura** do `sessions.db` do Devin (texto do chat) e dos arquivos rollout do Codex em `~/.codex/sessions`. Nenhum dado é enviado para fora, e a conversa coordenadora e sessões do usuário são sempre preservadas. Desativar a opção passa `--keep-open` e ignora toda limpeza nativa.

### Caches locais e arquivos de estado somente leitura
- Para o seletor de modelos e desambiguação de foco em múltiplos chats, o ReviewDock lê localmente em modo somente leitura o `agent-model-catalog.db` do Orca, o `profile-state.db` do Orca (extraindo apenas `uiLanguage` e os campos de aba ativa de `workspaceSession` via SQLite `json_extract`), os metadados `acp-messages` do Devin Desktop e a saída local `devin models list` quando não há cache do Desktop. Sem requisições de rede ocultas, telemetria ou proxies.

### Hooks de inicialização (`agent.launch.before`: `DEVIN_MODEL` e Codex `-c service_tier`)
- **Hook de terminal Codex `Fast` (`serviceTier`)**: Quando um slot do Codex seleciona **Fast** (desativado por padrão) em um modelo com `serviceTier`, o ReviewDock injeta `-c service_tier=priority` (ou o nível anunciado pelo modelo) no comando CLI do Codex **apenas durante uma revisão ativa do ReviewDock nesse workspace**. Nunca altera execuções comuns fora do ReviewDock nem `~/.codex/config.toml`, e aplica-se apenas a execuções **Terminal CLI** (sessões de Chat nativo do Orca não acionam `agent.launch.before`).
- **Devin `DEVIN_MODEL` — Aplicar em novos terminais desativado (padrão, `devinLaunchHook: false`)**: o ReviewDock injeta o `DEVIN_MODEL` escolhido nas revisões Devin iniciadas pelo ReviewDock e em execuções do Devin em um workspace **enquanto houver uma revisão Devin ativa em andamento** (pois o Orca inicia `devin acp` e envia os prompts depois via ACP, não sendo possível distingui-los apenas pela linha de comando). Execuções com `--model` explícito ou que apontam para um spec não relacionado permanecem intocadas.
- **Devin `DEVIN_MODEL` — Aplicar em novos terminais ativado (`devinLaunchHook: true`)**: define `DEVIN_MODEL` em todas as execuções oficiais do `devin` nesse workspace sem `--model` explícito; nunca altera configurações globais nem injeta proxies. **Obsoleto**: este interruptor será removido numa versão futura; as configurações que já o têm ativado continuarão a funcionar até lá.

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
