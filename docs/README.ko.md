<div align="center">
  <img src="../assets/icon.png" alt="ReviewDock" width="88" height="88" />
  <h1>ReviewDock</h1>
  <p><strong>Orca에서 Codex, Claude, Gemini, Devin, Cursor를 함께 실행해 코드와 계획을 리뷰하세요 — 버그 탐지, 수정 계획 확인, 되돌리기 가능한 패치까지 100% 로컬.</strong></p>
  <p>
    <a href="https://orca.dev/plugins/etheranl/reviewdock"><strong>Orca에서 열기 →</strong></a> ·
    <a href="../CHANGELOG.md">v2.3.0 변경 이력</a> ·
    <a href="../LICENSE">MIT 라이선스</a> ·
    <span>11개 언어 지원</span>
  </p>
  <p>
    <a href="../README.md">English</a> ·
    <a href="README.zh-CN.md">简体中文</a> ·
    <a href="README.zh-TW.md">繁體中文</a> ·
    <a href="README.ja.md">日本語</a> ·
    <strong>한국어</strong> ·
    <a href="README.es.md">Español</a> ·
    <a href="README.fr.md">Français</a> ·
    <a href="README.pt.md">Português</a> ·
    <a href="README.ru.md">Русский</a> ·
    <a href="README.tr.md">Türkçe</a> ·
    <a href="README.de.md">Deutsch</a>
  </p>
  <img src="../assets/cover.png" alt="ReviewDock v2.1.1 — Orca 멀티 에이전트 코드 및 계획 리뷰, 수정 계획 확인과 라운드별 패치 되돌리기" width="100%" />
</div>

---

## 왜 ReviewDock인가요?

- **8개 AI 에이전트로 사각지대 동시 탐지**: **Codex**, **Claude**, **Antigravity(Gemini/Claude)**, **Devin**, **Cursor**, **Pi**, **OpenCode**, **MiMo Code** 병렬 독립 감사를 실행하며 채널별 최신 모델 자동 추적(`Latest`), 동일 도구 멀티 모델 슬롯(`+`), `2x` 중복 합의 배지를 지원합니다.
- **통합 코드·아키텍처 리뷰 — 토글 없는 자동 수렴**: 모든 리뷰에서 **구체적 구현 버그와 아키텍처·설계 품질을 함께** 점검하며 6단계 범위(`자동`, `커밋 전`, `최근 커밋`, `브랜치`, `전체 저장소`, `설계 / 계획 (구현 전)`; 클린 저장소·비 Git 폴더에서는 `자동`이 설계 리뷰로 자동 전환)를 지원합니다. `설계 / 계획 (구현 전)`은 **하이브리드 입력**(선택 설계 문서 0–3개 + 대화 변경분), 읽기 전용 코드베이스 교차 검증, 코드 수정 금지 자동 개정 가드레일을 제공합니다. 리뷰어 2명 이상일 때 상단 **최종 취합** 선택기에서 **★ Lead Reviewer**를 고르면(읽기 전용에서도) **단일 최종 설계 종합 결론**을 생성(교차 리뷰 생략)하고, 미지정 시 **라운드 내 동료 교차 리뷰**와 보수적 `issueResolutions` 원장 수렴을 자동 실행합니다.
- **Apple macOS HIG 사이드바, 실시간 지적 미리보기 & 멀티 라운드 페이저**: 실행 중 도착하는 지적을 실시간으로 확인하고 `◀ R1 / R2 ▶` 페이저로 과거 라운드·수정 패치를 읽기 전용으로 탐색하며, 계속 화면 상단에서 **자동 수정**과 구성을 바로 편집해 `fix-*.patch` LIFO 되돌리기와 함께 다음 라운드를 실행할 수 있습니다.
- **100% 로컬 우선, 텔레메트리 제로**: 활성 Orca 채팅 재사용(추가 탭 0), 자동 커밋/푸시 없음, 외부 서버/프록시 없음, 최소 **5개 권한**, Orca 다크/라이트 테마 및 11개 UI 언어 자동 동기화.
- **Orca 페어링 원격 디바이스 지원(크로스 OS 연합)**: 페어링된 Orca 서버의 워크스페이스(macOS 데스크톱 ↔ Windows / Linux)를 자동 감지하고, 원격 설치 에이전트 및 모델 카탈로그 조회·호스트별 프로필 분리·공식 연합 오케스트레이션(`--on <environment>`) 실행 후 진행 상황과 리포트를 로컬 사이드바에 동기화합니다(추가 권한 없음).

## 2단계 빠른 시작

1. **Orca에 설치**: [**Orca에서 열기**](https://orca.dev/plugins/etheranl/reviewdock)를 클릭하거나 CLI에서 실행:
   ```bash
   orca plugin install etheranl/reviewdock
   ```
   *(또는 Orca UI: **설정 → 플러그인 → 플러그인 추가 → Git URL에서…**에 `https://github.com/etheranl/reviewdock` 입력. 활성화 전 5개 권한이 명확히 표시됩니다.)*
2. **범위와 리뷰어 선택 후 리뷰 시작**: 상태 표시줄에서 `ReviewDock`을 열고 범위와 리뷰어(**★ Lead** 지정 시 Lead 큐레이션, 미지정 시 자동 교차 리뷰)를 고른 뒤 **리뷰 시작** 클릭 — 리포트, 우선순위 원장, `file:line` 점프, 되돌리기 패치가 사이드바에 바로 표시됩니다.

## 화면 미리보기

<table>
  <tr>
    <td width="50%">
      <img src="../assets/screenshot-dark.png" alt="6단계 통합 범위, 상단 자동 수정, Apple macOS HIG 사이드바 및 추가 슬롯" width="100%" />
      <p align="center"><strong>통합 설정, 상단 자동 수정 &amp; 멀티 모델 슬롯</strong><br/><sub>6단계 범위, 상단 배치 자동 수정, macOS HIG 사이드바, Codex Fast 훅, Devin 3단계 선택기 및 (+) 슬롯</sub></p>
    </td>
    <td width="50%">
      <img src="../assets/screenshot-lead-flow.png" alt="멀티 라운드 페이저, Lead 큐레이션, 인라인 트리아지 및 라운드별 패치 되돌리기" width="100%" />
      <p align="center"><strong>멀티 라운드 페이저, Lead 큐레이션 &amp; 라운드별 패치 되돌리기</strong><br/><sub>◀ R1 / R2 ▶ 이력 페이저, #1/#2 Lead 순위, 인라인 수정/기각/위험 수용, 라운드별 Undo 패치 및 컴팩트 푸터</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="../assets/screenshot-architecture.png" alt="수정 계획 승인, 실시간 지적 미리보기, 48px 중지 바 및 내장 마크다운 뷰어" width="100%" />
      <p align="center"><strong>실시간 지적, 수정 계획 승인 &amp; 리포트 뷰어</strong><br/><sub>승인된 수정 계획, 실행 중 실시간 지적 미리보기, 48px 중지 바 및 내장 Markdown 뷰어</sub></p>
    </td>
    <td width="50%">
      <img src="../assets/screenshot-light.png" alt="네이티브 macOS 라이트 테마, 상단 자동 수정 및 멀티 라운드 지적 원장" width="100%" />
      <p align="center"><strong>macOS 라이트 테마 &amp; 로컬 우선 완성도</strong><br/><sub>Orca 테마 토큰 자동 적응, 11개 언어, 상단 자동 수정, 멀티 라운드 원장 및 텔레메트리 제로</sub></p>
    </td>
  </tr>
</table>

## 지원 에이전트

| 에이전트 | 실행 채널 | 모델 | 추론 강도 | 속도 / Fast | 비고 |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | `orca orchestration` / `agent launch` | ✅ | ✅ | 터미널 CLI (`serviceTier`) | 로컬 Orca 카탈로그 자동 탐색; 선택형 **Fast**는 활성 실행 중 터미널 훅으로 `-c service_tier=priority` 주입 |
| **Devin** | `orca orchestration` / `agent launch` | ✅ | 모델 ID 경유 | ✅ | 공급사 → 패밀리 → 강도 3단계 선택; 활성 실행 중 `DEVIN_MODEL` 훅 자동 적용 |
| **Antigravity** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | 로컬 Orca 카탈로그(`z1:` Zstd 디코딩); `+` 추가 슬롯 지원 |
| **Claude** | `orca orchestration` / `agent launch` | ✅ | ✅ | 변형 ID 경유 | 독립 Fast는 Claude 클라이언트 설정 준수 |
| **Cursor** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | `auto` 및 명시적 모델 ID 지원 |
| **Pi** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | 강도를 Pi `--thinking`으로 매핑 |
| **OpenCode** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | `default` 또는 명시적 모델 ID |
| **MiMo Code** | `orca orchestration` / `agent launch` | — | — | — | 클라이언트 설정 준수 |

## 권한 및 로컬 보안

ReviewDock은 Orca `trusted-worker` 플러그인으로서 **최소 5개 권한**만 선언합니다(클라우드 API·텔레메트리·프록시·자동 커밋 없음):

| 권한 / 메커니즘 | 정확한 로컬 범위 |
| --- | --- |
| `workspace:read` / `workspace:write` | 포커스된 워크스페이스 식별, 사이드바 토글 및 에디터 `file:line` 이동. |
| `agent:read` / `agent:launch` / `terminal:send` | 기존 활성 Orca 채팅/터미널 재사용(추가 탭 0), 병렬 리뷰어 실행 및 중지 신호 전송. |
| 범위 제한 `agent.launch.before` 훅 | **해당 워크스페이스에서 ReviewDock 실행 중일 때만** Codex `-c service_tier=priority`(터미널 CLI 전용) 또는 Devin `DEVIN_MODEL` 적용. `~/.codex/config.toml`이나 일반 세션은 건드리지 않습니다. |
| 되돌리기 패치 & Bot Home 보호 | `fix-origin.patch` / `fix-reviewer-<slot>.patch` 기반 LIFO **되돌리기/재적용**; 현재 채팅(비리뷰어)이 수정할 때는 먼저 수정 계획(`fix-plan.md`)을 공유하고 리뷰어 승인을 받은 뒤 코드를 편집; Orca Bots 채팅은 1라운드 읽기 전용(`bot-home-readonly`)으로 `SOUL.md`, `MEMORY.md`, `bot.json`을 엄격 보호. |
| 하위 세션 자동 종료(선택) | 기본 활성: 완료된 워커를 해제하고 로컬 읽기 전용 지문(`sessions.db`, `~/.codex/sessions`) 일치 시 ReviewDock 임시 Devin CLI 세션 제거(`rm --force`) 및 Codex 복구 가능 아카이브(`codex archive`) 수행. 코디네이터/사용자 채팅은 항상 보호. 끄면 `--keep-open` 전달. |

## 선택 사항: `/cr` 채팅 스킬

프로젝트 채팅에서 `/cr`로 다중 라운드 리뷰를 실행하려면 `v2.3.0` 고정 영문 스킬을 설치하세요:

```bash
mkdir -p ~/.agents/skills/cr
curl -fsSL https://raw.githubusercontent.com/etheranl/reviewdock/v2.3.0/skills/cr/SKILL.md -o ~/.agents/skills/cr/SKILL.md
```

<details>
<summary><strong>상세 기능, 명령어 및 설정 경로</strong></summary>

- **워크트리별 독립 프로필(`workspaceProfiles`)**: 3단계 상속(현재 워크트리 → 같은 저장소 최신 sibling → 전역 기본값)을 `~/.orca/cr-models.json`에 안전 저장(`.lock` + SHA-256 CAS).
- **6단계 통합 범위·구현 전 설계 리뷰·상단 자동 수정·macOS 고정 푸터**: `자동`(클린 시 설계 리뷰 자동 전환) / `커밋 전` / `최근 커밋` / `브랜치` / `Full repo`(전체 저장소) / `설계 / 계획 (구현 전)`(하이브리드 0–3 문서 + 대화 증분, 읽기 전용 코드 검증, 저장소 내 문서 제자리 개정 또는 `revised-proposal.md` + diff 스냅샷 및 비설계 파일 경고), `findings-ledger.json`(`RD-NNN`), 2명 이상 + Lead 지정 시 직접 큐레이션·미지정 시 자동 교차 리뷰; 대기 및 계속 화면 상단의 **자동 수정**과 컴팩트 macOS 고정 액션 바에서 `owner-notes.md`(`0o600`) 계속 실행 및 누락 리뷰어만 재시도 지원.
- **중지 수렴 및 로컬 읽기 전용 캐시**: **중지** 시 중단된 라운드는 항상 `STOPPED`로 확정됩니다. 모델 탐색은 `agent-model-catalog.db`, `profile-state.db`, `acp-messages`, `devin models list`를 로컬 읽기 전용으로 참조하며, 활성 실행 중 `devin acp` 실행에만 `DEVIN_MODEL`을 적용합니다(명시적 `--model` 전달 시 제외).
- **명령어**: `ReviewDock: Toggle Panel`, `ReviewDock: Start Workspace Review`, `ReviewDock: Refresh Model Catalog`; 환경 변수 `REVIEWDOCK_UI_LOCALE`.

</details>

## 라이선스

[MIT](../LICENSE) © [etheranl](https://github.com/etheranl)
