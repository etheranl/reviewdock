<div align="center">
  <img src="../assets/icon.png" alt="ReviewDock" width="88" height="88" />
  <h1>ReviewDock</h1>
  <p><strong>Deixe Codex, Claude, Gemini, Devin e Cursor revisarem juntos seu código e arquitetura no Orca — 100% local.</strong></p>
  <p>
    <a href="https://orca.dev/plugins/etheranl/reviewdock"><strong>Abrir no Orca →</strong></a> ·
    <a href="../CHANGELOG.md">Changelog v1.7.0</a> ·
    <a href="../LICENSE">Licença MIT</a> ·
    <span>11 idiomas</span>
  </p>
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
  <img src="../assets/cover.png" alt="ReviewDock v1.7.0 — Bancada multiagente de revisão de código e arquitetura para Orca" width="100%" />
</div>

---

## Por que ReviewDock?

- **Encontre pontos cegos com 8 agentes de IA**: Execute auditorias paralelas independentes com **Codex**, **Claude**, **Antigravity (Gemini/Claude)**, **Devin**, **Cursor**, **Pi**, **OpenCode** e **MiMo Code**, além de slots multimodelo da mesma ferramenta (`+`) com consenso `2x`.
- **★ Lead Reviewer faz curadoria e corta ruído**: Designe um **★ Lead Reviewer** opcional para mesclar duplicados na causa raiz, priorizar bloqueadores `#1/#2`, auditar diffs de correção a partir da Rodada 2+, recalibrar severidades e podar falsos positivos ou superengenharia.
- **Revisão unificada de Código e Arquitetura — Convergência automática sem interruptor**: Cada revisão avalia **tanto bugs de implementação quanto qualidade arquitetural/design** em 6 escopos (`Auto`, `Não commitado`, `Último commit`, `Branch`, `Repositório completo` e `Conversa / Proposta`; em repos limpos ou sem Git, `Auto` recorre suavemente a `Conversa / Proposta`). Com `>= 2` revisores, escolher **★ Lead Reviewer** executa curadoria direta do Lead (sem revisão cruzada); sem Lead, executa automaticamente **revisão cruzada intrarrodada entre pares**. Compatível com **Autocorreção** (`fix-*.patch` LIFO) ou pausa somente leitura com notas opcionais.
- **100% local, zero telemetria**: Reaproveita seu chat ativo do Orca (0 abas extras), nunca faz commit/push automático, sem servidores externos nem proxies, acompanhando os temas claro/escuro e 11 idiomas do Orca.

## Início rápido em 2 passos

1. **Instale no Orca**: Clique em [**Abrir no Orca**](https://orca.dev/plugins/etheranl/reviewdock) ou execute:
   ```bash
   orca plugin install etheranl/reviewdock
   ```
   *(Ou na UI do Orca: **Configurações → Plugins → Adicionar plugin → De URL Git…** → `https://github.com/etheranl/reviewdock`. O Orca exibe exatamente as 5 permissões antes de ativar.)*
2. **Escolha escopo e revisores e clique em Iniciar**: Abra `ReviewDock` na barra de status, escolha escopo e revisores (**★ Lead** para curadoria direta ou sem Lead para revisão cruzada automática) e clique em **Iniciar** — relatórios, livro priorizado, saltos `file:line` e patches desfazíveis aparecem direto na barra lateral.

## Prévia visual

<table>
  <tr>
    <td width="50%">
      <img src="../assets/screenshot-dark.png" alt="Livro de achados curado com ranking Lead, consenso 2x e desfazer patch" width="100%" />
      <p align="center"><strong>Livro curado &amp; desfazer patch</strong><br/><sub>Prioridade #1/#2, consenso 2x, poda de ruído, triagem inline, Desfazer e +1 rodada manual</sub></p>
    </td>
    <td width="50%">
      <img src="../assets/screenshot-lead-flow.png" alt="Lead Reviewer, pipeline ao vivo e Codex Fast" width="100%" />
      <p align="center"><strong>★ Lead Reviewer, Auto-fix no topo &amp; Codex Fast</strong><br/><sub>Escopo unificado em 6 níveis, Auto-fix no topo, barra inferior fixa compacta macOS, hook Codex Fast e seletor Devin</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="../assets/screenshot-architecture.png" alt="Revisão cruzada de Arquitetura, leitor integrado e nota do proprietário" width="100%" />
      <p align="center"><strong>Revisão cruzada automática &amp; continuação com notas</strong><br/><sub>Revisão cruzada automática sem Lead ou curadoria direta do Lead, leitor Markdown integrado e notas opcionais</sub></p>
    </td>
    <td width="50%">
      <img src="../assets/screenshot-light.png" alt="Tema claro adaptativo do Orca com arrastar para reordenar e 11 idiomas" width="100%" />
      <p align="center"><strong>Tema claro &amp; acabamento local-first</strong><br/><sub>Tokens nativos do Orca, 11 idiomas, arrastar para reordenar e cópias multimodelo (+)</sub></p>
    </td>
  </tr>
</table>

## Agentes compatíveis

| Agente | Canal | Modelo | Esforço | Velocidade / Fast | Notas |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | `orca orchestration` / `agent launch` | ✅ | ✅ | Terminal CLI (`serviceTier`) | Catálogo local do Orca; **Fast** opcional injeta `-c service_tier=priority` apenas em terminal durante execuções ativas |
| **Devin** | `orca orchestration` / `agent launch` | ✅ | Via ID modelo | ✅ | Seletor Provedor → Família → Esforço; hook `DEVIN_MODEL` limitado a execuções ativas |
| **Antigravity** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | Catálogo local (`z1:` Zstd); aceita slots extras `+` |
| **Claude** | `orca orchestration` / `agent launch` | ✅ | ✅ | Via variante | Fast avulso segue configurações do cliente |
| **Cursor** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | Suporta `auto` e IDs explícitos |
| **Pi** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | Mapeia esforço para `--thinking` |
| **OpenCode** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | Usa `default` ou ID explícito |
| **MiMo Code** | `orca orchestration` / `agent launch` | — | — | — | Segue configurações do cliente |

## Permissões e segurança local

O ReviewDock roda como plugin `trusted-worker` com **5 permissões mínimas** — zero APIs em nuvem, zero telemetria, zero proxies e zero commits automáticos:

| Permissão / Mecanismo | Escopo local exato |
| --- | --- |
| `workspace:read` / `workspace:write` | Lê o workspace em foco, alterna a barra lateral e abre achados `file:line` no editor do Orca. |
| `agent:read` / `agent:launch` / `terminal:send` | Reutiliza seu chat/terminal ativo (0 abas extras), inicia revisores em paralelo e envia sinais de parada. |
| Hooks `agent.launch.before` escopados | Injeta `-c service_tier=priority` (Codex CLI) ou `DEVIN_MODEL` **estritamente durante uma execução ativa do ReviewDock** naquele workspace — nunca altera `~/.codex/config.toml` nem sessões externas. |
| Patches reversíveis e guarda Bot Home | Captura `fix-origin.patch` / `fix-reviewer-<slot>.patch` para **Desfazer / Reaplicar** LIFO; chats de Orca Bots rodam estritamente 1 rodada somente leitura (`bot-home-readonly`), protegendo `SOUL.md`, `MEMORY.md` e `bot.json`. |
| Fechamento automático de sub-sessões (opcional) | Ligado por padrão: libera sub-revisores concluídos, remove sessões temporárias Devin CLI (`rm --force`) e arquiva de forma recuperável Codex (`codex archive`) usando impressões digitais locais somente leitura (`sessions.db`, `~/.codex/sessions`), sempre preservando seu chat principal; desativar envia `--keep-open`. |

## Opcional: Skill de chat `/cr`

Instale a skill em inglês fixada na `v1.7.0` para disparar ciclos multi-rodadas via `/cr` em qualquer chat de projeto:

```bash
mkdir -p ~/.agents/skills/cr
curl -fsSL https://raw.githubusercontent.com/etheranl/reviewdock/v1.7.0/skills/cr/SKILL.md -o ~/.agents/skills/cr/SKILL.md
```

<details>
<summary><strong>Referência completa, comandos e caminhos</strong></summary>

- **Perfis por worktree (`workspaceProfiles`)**: herança em 3 níveis em `~/.orca/cr-models.json` (`.lock` + SHA-256 CAS).
- **Escopo unificado em 6 níveis, Auto-fix no topo e barra fixa macOS**: `Auto` (recorre a `Conversa / Proposta` quando o repo está limpo), `Não commitado`, `Último commit`, `Branch`, `Full repo` e `Conversa / Proposta`; `findings-ledger.json` (`RD-NNN`); `>= 2` revisores com Lead fazem curadoria direta e sem Lead fazem revisão cruzada automática; **Auto-fix** no topo nos modos inativo e continuável com barra inferior fixa compacta estilo macOS, `owner-notes.md` (`0o600`) e **Reexecutar faltantes (n)**.
- **Convergência ao parar e caches locais somente leitura**: **Parar** encerra rodadas interrompidas sempre como `STOPPED`. Para descoberta de modelos, lê localmente em modo somente leitura `agent-model-catalog.db`, `profile-state.db`, `acp-messages` e `devin models list`; `DEVIN_MODEL` aplica-se a `devin acp` durante execuções ativas, exceto se `--model` explícito for informado.
- **Comandos**: `ReviewDock: Toggle Panel`, `ReviewDock: Start Workspace Review`, `ReviewDock: Refresh Model Catalog`; variável `REVIEWDOCK_UI_LOCALE`.

</details>

## Licença

[MIT](../LICENSE) © [etheranl](https://github.com/etheranl)
