<div align="center">
  <img src="../assets/icon.png" alt="ReviewDock" width="88" height="88" />
  <h1>ReviewDock</h1>
  <p><strong>Orca용 멀티 에이전트 코드 리뷰 워크벤치</strong></p>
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
  <p>
    <a href="https://orca.dev/plugins/etheranl/reviewdock">Orca 플러그인 페이지</a> ·
    <a href="../CHANGELOG.md">변경 이력</a> ·
    <a href="../LICENSE">MIT 라이선스</a>
  </p>
  <img src="../assets/cover.png" alt="ReviewDock 커버" width="100%" />
</div>

---

**ReviewDock**은 [Orca](https://orca.dev)용 로컬 우선 코드 리뷰 워크벤치입니다. 8개 AI 에이전트 중 1~N명을 골라 모델·추론 강도·최대 라운드 게이트를 한곳에서 제어하고, 포커스된 워크스페이스에 병렬 읽기 전용 리뷰를 즉시 실행할 수 있습니다. 외부 통신·프록시·텔레메트리 없이 Orca의 UI 언어와 테마에 자동 연동됩니다.

## 빠른 시작

1. **ReviewDock 설치**:
   - **CLI**:
     ```bash
     orca plugin install etheranl/reviewdock
     ```
   - **Orca UI**: **Settings → Plugins → Add plugin → From a Git URL…**에서 `https://github.com/etheranl/reviewdock` 입력(또는 [Orca 플러그인 페이지](https://orca.dev/plugins/etheranl/reviewdock)에서 설치).
   *(코드 플러그인 최초 활성화 시 Orca가 권한 목록과 `--approve <fingerprint>` 확인 명령을 안내합니다.)*
2. **패널 열기**: 상태 표시줄의 `ReviewDock` 클릭(또는 명령 팔레트 `ReviewDock: Toggle Panel`).
3. **라인업 구성**: 프리셋(`빠름` / `균형` / `정밀`) 선택 또는 에이전트별 모델·추론 강도·리뷰어 커스터마이즈.
4. **리뷰 실행**:
   - **리뷰 시작**을 클릭하면 **Codex**를 포함해 선택한 모든 에이전트가 포커스된 워크스페이스에서 즉시 병렬 실행되어 `~/.orca/cr-reports/`에 독립 리포트를 저장합니다.
   - *(선택)* 프로젝트 채팅에서 다중 라운드 **리뷰 → 수정 → 재검증** 루프를 자동 진행하려면 [`skills/cr/SKILL.md`](../skills/cr/SKILL.md)를 설치하고 `/cr`을 입력하세요.

## 주요 기능

- **활성 채팅 재사용 & Orca 네이티브 오케스트레이션(새 탭 0개)**：열려 있는 가장 최근의 네이티브 Orca Chat(Orca `1.4.287+` `orca agent send`) 또는 포커스된 에이전트 터미널을 그대로 재사용해 **Orca Orchestration**(`orca orchestration worker-start`)으로 **Codex**·**Devin** 포함 8개 리뷰어를 병렬 실행합니다. 완료된 워커는 자동 해제되며 기존 대화는 유지됩니다(구버전 Orca나 빈 워크스페이스는 단일 코디네이터로 자동 폴백).
- **프로젝트 / worktree별 독립 프로필(`workspaceProfiles`)**: 각 worktree의 리뷰어 구성, 모델/추론/속도, 프리셋, 리뷰 정책 및 워크스페이스 전용 포커스를 `~/.orca/cr-models.json`에 독립 저장합니다(대상 Git 저장소를 더럽히지 않음). 3단계 해석(**현재 worktree 재정의 → 동일 저장소 최신 sibling 상속(편집/실행 전 순수 읽기 전용) → 전역 기본값**)과 상단 프로필 바의 원클릭 **전역 기본 설정** / **기본값 복원**을 지원합니다.
- **2가지 리뷰 모드 전환(`코드` / `아키텍처`)**: **코드** 리뷰와 **아키텍처** 기술 설계 리뷰를 전환할 수 있습니다(워크스페이스별 3단계 상속 저장). **아키텍처** 모드에서도 깨끗한 Git 저장소가 차단되지 않으며, 재사용 코디네이터가 제안을 `<reportDir>/proposal-brief.md`로 요약하고 **`autoFix` 및 `fixWithReviewer` 토글을 모두 지원**합니다(대상별 수정: 코드 저장소는 코드/문서 수정 + LIFO 되돌리기 가능한 `fix-*.patch`, 대화 설계 제안은 `proposal-brief.md` / `round-<r>/revised-proposal.md` 개정; `bot-home-readonly`만 단일 라운드 읽기 전용 유지).
- **Orca Bots 영역 지원**: Orca Bot 채팅에서 바로 ReviewDock을 열어 별도의 대상 프로젝트 선택 없이 **현재 Bot 대화**를 즉시 리뷰합니다(`bot-home-readonly`, 단일 라운드 엄격한 읽기 전용으로 대화 맥락을 `proposal-brief.md`로 요약하며 `SOUL.md`, `MEMORY.md`, `bot.json` 등 모든 Bot Home 파일 수정을 원천 차단).
- **5단계 리뷰 범위 선택 및 실시간 미리보기**: **자동**(기본)·**미커밋**·**브랜치**·**최근 커밋**·**전체 저장소**(`Full repo`) 5단계를 전환하고 실제 대상 범위와 수정 주체 미리보기를 즉시 확인합니다. 스마트 **자동**은 깨끗한 `main`에서도 `HEAD~1..HEAD`를 일관되게 지정하며, **Full repo**는 Git 및 비-Git 폴더 모두에서 `.gitignore`, 의존성, 빌드 캐시, 바이너리를 자동 제외하고 전체 소스를 감사합니다.
- **내장 Orca Markdown 리포트 뷰어**: **요약**, **리포트**, 완료된 리뷰어 행을 클릭하면 ReviewDock 패널 안에서 문서 탭(요약·에이전트별·수정·이력)과 `file:line` 에디터 점프로 바로 열람할 수 있습니다.
- **항목별 결함 원장(`findings-ledger.json`), 안정적 `RD-NNN` ID 및 패널 개별 분류**: 구조화 `reviewdock-findings` JSON(선택 `evidence` 및 Markdown 폴백 포함)을 파싱해 `<reportDir>/findings-ledger.json`과 동기 스크립트 `<reportDir>/prepare-triage.mjs`로 라운드 간 안정적 `RD-001`… ID를 부여합니다. 근거가 없는 차단 항목에는 「근거 없음」 배지를 표시하고 타당성/처분/검증 3축 상태와 합의 배지(`2x`)를 추적하며, 사이드바에서 `file:line` 줄 이동과 항목별 **수정 / 기각 / 위험 수용**(선택 사유 입력 포함)을 즉시 저장합니다.
- **선택형 Lead Reviewer 총괄 큐레이션 및 초간결 실시간 역할 파이프라인 다이어그램**: 선택된 리뷰어 카드(`codex__2` 등 추가 슬롯 포함)에서 단일 **Lead Reviewer**(`★ Lead`, 워크스페이스별 3계층 상속·선택 해제/삭제 시 자동 초기화·단일 리뷰어 시 자동 생략)를 지정할 수 있으며, 패널에 초간결 역할 흐름(`초심 → [★ Lead →] 수정 / 읽기전용`)이 실시간으로 표시됩니다. Lead는 1라운드 독립 리뷰(엄격 O8 격리)와 아키텍처 교차 리뷰에 참여한 뒤 **읽기 전용 총괄 큐레이션 및 최종 확인 패스**를 수행합니다(라이브 세션 우선 재사용, 종료 시 모델/Hook 유지 폴백 실행). 모든 지적 사항을 **재병합·중복 제거**(`merged`/`mergedInto`, 출처 흡수 및 순환/미존재 대상 fail-closed 검증), **우선순위 재정렬**(`#1`, `#2`… 를 원장·요약·패널·수정 큐에 반영), **실제 소스 검증 및 2라운드 이후 수정 diff 감사**(`git diff` / `fix-*.patch`의 부적절한 변경 감지), **심각도 재평가**(상향·하향 모두 지원 및 `originalSeverity` 보존), **오탐 및 부적절·과잉 설계·범위 외 변경 제안 제외**(`rejectionCategory`)를 수행하며 누락·오류 시 fail-closed `INCOMPLETE`를 유지합니다. 아키텍처 모드에서는 우선순위가 정렬된 **Lead 최종 확인 아키텍처 최적화 권고안**과 명시적 「기각 / 제외된 제안」 섹션을 생성합니다.
- **동일 도구 다중 모델 병렬 리뷰 슬롯(`+` 복제 추가)**: 모든 에이전트 카드의 `+` 버튼으로 워크스페이스별 추가 슬롯(`<agent>__2`, 도구당 최대 4개 / 전체 추가 최대 12개)을 생성할 수 있습니다. 예를 들어 **Antigravity**에서 **Claude Opus**와 **Gemini**를 동시에 실행해 슬롯별 모델/추론/속도, 독립 리포트(`<slotId>-review.md`), 모델 간 `2x` 중복 제거 합의를 활용할 수 있으며, 서로 다른 모델의 다중 Devin 슬롯은 `DEVIN_MODEL` 충돌 방지를 위해 자동 직렬 디스패치됩니다.
- **8개 AI 에이전트 & 실시간 로컬 카탈로그 탐색(`z1:` Zstd 디코딩 + Devin 폴백)**: **Codex**, **Devin**(공급업체 → 제품군 → 추론 강도 3단계 단일 모델, 선택적 `DEVIN_MODEL` 훅, Devin Desktop 캐시 우선 및 `orca-cache` 폴백), **Antigravity**, **Cursor**, **Claude**, **Pi**, **MiMo Code**, **OpenCode** 지원 및 macOS/Linux/Windows에서 최신 Orca `agent-model-catalog.db`의 `z1:` Zstd 압축 행을 실시간 디코딩합니다.
- **영어 기준, Orca 11개 언어 자동 추종**: 영어를 기본 기준으로 삼고 Orca의 `uiLanguage`(`en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`)에 맞춰 패널·상태 표시줄·명령 응답·생성 리포트 언어를 자동 동기화합니다(`REVIEWDOCK_UI_LOCALE`로 고정 가능).
- **결정적 품질 게이트·항목별 검증·커버리지 선언·원클릭 승인**: `maxRounds`(패널에서는 `1–5`, 저장된 최대 `20` 값은 계속 유효)와 **저위험만 자동 통과**(모든 라운드 적용)를 독립 설정합니다. 미해결 **Medium / High**는 항상 차단하며 파싱 불가 비차단 리포트 및 2라운드 이후 필수 `reviewdock-verification` 누락 리포트는 `INCOMPLETE`(`unparsedReport` / `missingVerification`, 수렴 차단기 오작동 방지)로 fail-closed 처리합니다. `Full repo` 첫 라운드는 `reviewdock-coverage`를 추적해 미선언/부분 커버 시 `PASS_WITH_NOTES`로 제한합니다. 오탐 기각(`skipped`) 또는 2라운드 이의 항목은 `NEEDS_SIGN_OFF`(철회 시 확인된 근거 필수)로 정산되며 **확인 후 통과**로 승인할 수 있고, 사용자의 항목별 기각·위험 수용은 사유를 보존한 채 `PASS_WITH_NOTES`로 정리됩니다. 회귀 요약은 `n / N` 검증 진행률과 리뷰어별 보고/독자 확인 건수를 표시하며, 단일 리뷰어 수정 시 독립 재검토 미실시 안내를 표시합니다(`review-summary.md`가 최종 판정의 단일 진실 소스).
- **수동 계속하기 — 쓰기 가능 `+1` 수정·재검토 & 읽기 전용 메모 포함 다음 라운드(양 모드 지원)**:
  - **자동 수정 켜짐(`autoFix = true`, 코드 & 아키텍처)**: `maxRounds`에서 자동 하드 스톱을 유지하되 대응 가능한 High / Medium 블로커가 남아 있으면(`bot-home-readonly` 제외) **수정 후 1회 재검토**(`cr.continueFixAndReReview`)로 `~/.orca/cr-models.json` 변경 없이 해당 실행만 `+1` 연장해 동일 `runDir`·`findings-ledger.json`·이전 패치를 유지하며 1사이클 실행합니다.
  - **자동 수정 꺼짐(`autoFix = false`, 코드 & 아키텍처)**: 각 라운드 완료 후 파일을 수정하지 않고 일시 중지하며 선택형 **추가 메모 입력란** + **N라운드 계속**(`cr.continueNextRound`) 버튼을 제공합니다. `~/.orca/cr-models.json`을 변경하지 않고 메모(≤16 KiB)를 `round-<r+1>/owner-notes.md`(`0o600`, 셸 삽입 금지)에 저장하며 수동 수정 내역을 재스냅샷하고 원장·사용자 결정을 유지한 채 다음 라운드를 읽기 전용으로 실행합니다(반복 가능).
- **누락 리뷰어만 재시도 및 건너뛰기 즉시 정산**: 라운드가 `INCOMPLETE` 또는 `STOPPED`로 끝나면 **누락만 재시도 (n)** 클릭 시 동일 라운드의 유효 리포트(`proposal-brief.md`, 2라운드 수렴 컨텍스트, 원래 소요 시간, 사용자 개별 분류 결과 포함)를 새 불변 실행 폴더로 복사하고 실패·누락·파싱 실패·검증 누락·모델 변경 슬롯만 다시 디스패치합니다. 보조 **전체 재시도** 버튼, 진행/탭/요약의 **유지** 배지, 워크스페이스 코드 변경 시 자동 전체 재시도 폴백, 실패 리뷰어 선택 해제 후 **유효 리포트로 정산**을 통한 0세션 즉시 정산을 지원합니다.
- **아키텍처 모드 통합 단일 라운드 모델(1라운드 = 독립 리뷰 + 라운드 내 동료 교차 리뷰 + Lead 결정)**: 슬롯 분담 없이 **하나의 `Round r` 안에서** **서브단계 `r.1` 병렬 독립 리뷰**(엄격 O8 격리) → **서브단계 `r.2` 병렬 라운드 내 동료 교차 리뷰**(`<slotId>-cross-review.md`, 라이브 세션 우선 재사용, 라운드 2를 소모하지 않음) → **서브단계 `r.3` Lead 큐레이션 및 결정**(단일 리뷰어는 `r.2`/`r.3` 생략)을 완결합니다. `autoFix = true`면 승인된 수정 적용 후 다음 라운드 전체 검증으로 진행하고, `autoFix = false`면 일시 중지 후 소유자 확인 및 선택 계속을 대기합니다(기존 v1.6.2 기록과 100% 호환).
- **분리된 이중 수정 스위치, 실시간 수정 주체 예측, 핑퐁 방지 수렴 가드 및 역할별 패치 되돌리기**:
  - **자동 수정 및 재리뷰**(신규 설치 기본 **켜짐**; 기존 설정에 명시적 `false`가 있으면 마이그레이션 시 읽기 전용 유지): Git 워크스페이스에서 **재사용된 현재 원본 대화만** 최소 범위로 수정하고 배경 리뷰어는 엄격히 읽기 전용을 유지합니다. 재사용할 원본 대화가 없거나 비-Git 폴더이면 읽기 전용으로 안전 강등(리뷰어가 몰래 코드를 수정하지 않음)되며 스위치 아래 실시간 예측 배지가 표시됩니다.
  - 하위 스위치 **리뷰어 수정 허용**(기본 **꺼짐**; 상위 스위치가 꺼지면 비활성화되되 저장 상태 유지): 다중 리뷰어(2명 이상)에서는 먼저 병렬 읽기 전용 리뷰를 수행한 뒤, 확인된 High/Medium 차단 이슈를 제기한 리뷰어만 **순차적으로 자체 수정**(합의 이슈는 첫 제기자만 담당하며 각 슬롯별 `fix-reviewer-<slotId>.patch` 분리 저장) 후 다음 라운드 회귀 검증을 진행합니다. 단일 리뷰어(1명)에서는 직접 자체 수정을 허용하며 **“독립 재검증 없음(단일 리뷰어 수정 모드)”** 안내를 표시합니다.
  - 자동 `git commit` / `push` / 브랜치 전환 금지. 객관적 **High / Medium** 결함만 수정을 트리거하며 2라운드부터 회귀 잠금과 진동/비수렴 회로 차단기(`중단 · 결정 필요`)를 적용합니다. 역할별 패치 스냅샷(`fix-origin.patch` / `fix-reviewer-<agent>.patch`, 기존 `fix-<agent>.patch` 호환)으로 안전하게 **되돌리기 / 재적용**할 수 있습니다.
- **즉시 중지 수렴, 워커 해제 및 엄격한 네이티브 세션 정리**: 실행 중 **중지** 클릭 시 `orca orchestration worker-stop` + `worker-release`(포커스 터미널 코디네이터에는 `--interrupt` 추가)를 연쇄 호출하고 제한 시간 수렴과 중단 패치 캡처를 수행하며, 중단된 부분 리포트가 잘못 `PASS`가 되지 않도록 항상 `STOPPED`로 확정합니다. **하위 리뷰 세션 자동 닫기**(기본 켜짐)가 활성화되면 완료 워커를 해제하고 워커 전용 다요소 지문(`spec-<agent>.md`, `taskId` 또는 비코디네이터 UUID)이 일치할 때만 네이티브 정리를 수행합니다——**Devin**은 임시 리뷰 세션 제거(`rm --force`), **Codex**는 복구 가능한 `codex archive <uuid>`만 실행하며 코디네이터·사용자 대화는 무조건 보호됩니다. 끄면 `--keep-open`을 전달하고 모든 정리를 건너뜁니다.
- **간결한 영구 리뷰 요약 문서**: `~/.orca/cr-reports/` 아래에 `review-summary.md`, `LATEST-SUMMARY.md`, 최근 50회 누적 `HISTORY.md`를 자동 저장하여(Git 작업 트리 무오염) 컨텍스트 유실을 방지합니다.
- **네이티브 UI & 로컬 우선 보안**: Orca 다크/라이트 `--orca-*` 토큰 대응, 드래그·키보드 정렬(`↑`/`↓`/`←`/`→`), 엄격한 로컬 워크스페이스 격리, 멱등 실행 추적, `.lock` + SHA-256 기반 fail-closed 설정 저장. 외부 CDN·텔레메트리·프록시 없음.

## 스크린샷

<p align="center">
  <img src="../assets/screenshot-dark.png" alt="ReviewDock 다크 테마" width="49%" />
  <img src="../assets/screenshot-light.png" alt="ReviewDock 라이트 테마" width="49%" />
</p>

## 지원 에이전트 및 실행 기능

| 에이전트 | 직접 실행 채널 | 모델 | 추론 강도 | 속도 옵션 | 비고 |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | `orca orchestration` / `agent launch` | ✅ | ✅ | Terminal CLI (`serviceTier`) | 로컬 Orca 카탈로그 자동 감지; Fast 선택 시 `agent.launch.before`로 Terminal CLI 실행에 `-c service_tier=priority` 주입(네이티브 Chat은 클라이언트 설정 따름) |
| **Devin** | `orca orchestration` / `agent launch` | ✅ | 모델 ID 기반 | ✅ | `agent.launch.before` 훅으로 `DEVIN_MODEL` 자동 설정 |
| **Antigravity** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | 로컬 Orca 카탈로그에서 자동 탐색 |
| **Claude** | `orca orchestration` / `agent launch` | ✅ | ✅ | 변형 ID 기반 | 단독 Fast 모드는 Claude 클라이언트 설정 준수 |
| **Cursor** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | `auto` 및 명시적 모델 ID 지원 |
| **Pi** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | 추론 강도를 `--thinking`으로 매핑 |
| **OpenCode** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | `default` 또는 명시적 모델 ID |
| **MiMo Code** | `orca orchestration` / `agent launch` | — | — | — | 모델·속도는 MiMo Code 클라이언트 설정 준수 |

## 명령어 및 선택적 `/cr` 스킬

Orca 명령 팔레트에서 **ReviewDock** 검색:
- `ReviewDock: Toggle Panel` — 사이드바 패널 열기/닫기(상태 표시줄 클릭과 동일)
- `ReviewDock: Start Workspace Review` — 포커스된 워크스페이스 읽기 전용 리뷰 실행
- `ReviewDock: Refresh Model Catalog` — 로컬 캐시 및 UI 언어 새로고침

선택적 `/cr` 다중 라운드 스킬 한 줄 설치(저장소 클론 불필요):
```bash
mkdir -p ~/.agents/skills/cr
curl -fsSL https://raw.githubusercontent.com/etheranl/reviewdock/v1.6.2/skills/cr/SKILL.md -o ~/.agents/skills/cr/SKILL.md
```

## 설정 파일 및 경로

| 경로 / 변수 | 설명 |
| --- | --- |
| `~/.orca/cr-models.json` | ReviewDock 영구 설정(전역 기본값, worktree별 `workspaceProfiles`·`leadReviewer`·`extraSlots` 및 포커스, 모델/추론/속도, 프리셋, 배치, 라운드·수정 정책). |
| `~/.orca/cr-reports/<project>/<runId>/` | 실행별 격리 디렉터리(`run-meta.json`, 결함 원장 `findings-ledger.json`, 동기 스크립트 `prepare-triage.mjs`, `spec-<slotId>.md`, `<slotId>-review.md`, `review-summary.md`, 역할별 롤백 패치 `fix-origin.patch` / `fix-reviewer-<slotId>.patch` 및 구버전 `fix-<agent>.patch`). |
| `~/.orca/cr-reports/<project>/HISTORY.md` | 최근 50회 멱등 리뷰 원장 및 `LATEST-SUMMARY.md`(Git 저장소 무변경). |
| `REVIEWDOCK_UI_LOCALE` | 특정 언어를 고정하고 싶을 때 사용하는 선택적 환경 변수(예: `ko`, `en`, `zh`, `ja`). |

## 권한 및 개인정보 보호

ReviewDock은 Orca `trusted-worker` 플러그인으로 `orca-plugin.json`에 다음 5가지 권한을 선언합니다:
- `workspace:read` — 포커스된 워크스페이스 식별자와 로컬 워크스페이스 목록을 읽어 정확한 대상 프로젝트를 지정합니다.
- `workspace:write` — 상태 표시줄 클릭 시 Orca 오른쪽 사이드바를 토글하고 리뷰 위치 이동 등 UI 동작을 수행합니다.
- `agent:read` — 워크스페이스의 활성 에이전트 및 대화 상태를 조회하여 기존 대화를 재사용하고 리뷰 진행률을 추적합니다.
- `agent:launch` — Orca 네이티브 방식으로 코디네이터 세션 또는 리뷰어 에이전트를 실행합니다.
- `terminal:send` — 재사용 가능한 실행 중 에이전트 터미널이나 대화로 리뷰 지시와 중지 신호를 전달합니다.

### 완료 시 하위 리뷰 세션 자동 닫기(기본 켜짐)
- 활성화 시 완료된 하위 리뷰 워커를 해제하고 일치하는 ReviewDock Devin CLI 하위 리뷰 세션을 **영구 삭제**(`devin rm --force`)하며, 일치하는 Codex 하위 리뷰 세션을 복구 가능하게 **보관**(`codex archive`, `delete`는 호출하지 않음)합니다.
- ReviewDock이 직접 시작한 하위 리뷰만 엄격히 식별하기 위해(워커 전용 지문인 `spec-<slotId>.md`, `taskId`, 워커 세션 UUID로만 매칭하며 일반 보고서 디렉터리·경로는 제외) **로컬**에서 Devin의 `sessions.db`(대화 텍스트)와 `~/.codex/sessions` 하위 Codex 롤아웃 파일을 읽기 전용으로 읽습니다. 어떠한 데이터도 업로드하지 않으며 코디네이터 대화와 무관한 사용자 세션은 항상 보존됩니다. 토글을 끄면 `--keep-open`을 전달하고 모든 정리를 건너뜁니다.

### 로컬 읽기 전용 캐시 및 상태 파일
- 모델 선택기와 다중 대화 포커스 판별을 위해 로컬에서 Orca의 `agent-model-catalog.db`, Orca의 `profile-state.db`(SQLite `json_extract`로 `uiLanguage` 설정 및 `workspaceSession` 활성 탭 필드만 추출), Devin Desktop의 `acp-messages` 메타데이터, 그리고 Desktop 캐시가 없을 때의 로컬 `devin models list` CLI 출력을 읽기 전용으로 읽습니다. 숨겨진 외부 네트워크 요청, 텔레메트리 또는 프록시 변경은 전혀 없습니다.

### 실행 훅(`agent.launch.before`: `DEVIN_MODEL` 및 Codex `-c service_tier`)
- **Codex `Fast`(`serviceTier`) 터미널 훅**: `serviceTier`를 지원하는 모델의 Codex 슬롯에서 **Fast**(기본 꺼짐)를 선택하면, ReviewDock은 **해당 워크스페이스에서 활성 ReviewDock 리뷰가 실행 중인 동안에만** Codex 터미널 실행 명령에 `-c service_tier=priority`(또는 모델이 선언한 티어)를 주입합니다. 일반 비-ReviewDock Codex 실행이나 `~/.codex/config.toml`은 건드리지 않으며 **Terminal CLI** 실행에만 적용됩니다(Orca 네이티브 Chat 세션에서는 `agent.launch.before`가 호출되지 않습니다).
- **Devin `DEVIN_MODEL` — 새 터미널에 자동 적용 꺼짐(기본, `devinLaunchHook: false`)**: ReviewDock이 시작한 Devin 리뷰와 **해당 워크스페이스에서 활성 Devin 리뷰가 실행 중인 동안의 Devin 실행**에 선택한 `DEVIN_MODEL`을 주입합니다(Orca가 `devin acp` 실행 후 ACP로 프롬프트를 전달하므로 명령줄만으로 구분할 수 없기 때문입니다). `--model`을 명시했거나 무관한 spec 경로를 가리키는 실행은 그대로 둡니다.
- **Devin `DEVIN_MODEL` — 새 터미널에 자동 적용 켜짐(`devinLaunchHook: true`)**: 해당 워크스페이스에서 `--model`을 명시하지 않은 모든 공식 `devin` 실행에 `DEVIN_MODEL`을 설정합니다. 전역 에이전트 설정 변경이나 프록시 주입은 절대 하지 않습니다. **더 이상 사용되지 않음**: 이 토글은 향후 버전에서 제거됩니다. 이미 켜져 있는 설정은 그때까지 계속 동작합니다.

## 자주 묻는 질문

- **「리뷰 시작」과 `/cr`은 언제 각각 사용하나요?**  
  사이드바의 **리뷰 시작**은 Codex를 포함한 모든 선택 에이전트를 원클릭으로 즉시 병렬 실행합니다. 다중 라운드 **리뷰 → 수정 → 재검증** 루프가 필요할 때만 선택 스킬을 설치해 프로젝트 채팅에 `/cr`을 입력하세요.
- **패널과 리포트 언어는 어떻게 바꾸나요?**  
  영어를 기본 기준으로 **Orca 설정 → 언어**(11개 언어)를 자동 추종합니다. 변경 후 오른쪽 상단 새로고침을 누르거나 패널을 다시 여세요.
- **새로 추가한 모델이 목록에 보이지 않습니다.**  
  오른쪽 상단 새로고침 아이콘(또는 `ReviewDock: Refresh Model Catalog`)을 실행하세요.

## 개발 및 테스트

```bash
orca plugin validate .          # 매니페스트, 권한, 에셋 검증
orca plugin test .              # 전체 격리 테스트 실행(실제 Chromium CSP DOM 포함)
orca plugin dev watch .         # 개발 중 실시간 리로드
orca plugin release-entry . --json
```

## 라이선스

[MIT](../LICENSE) © [etheranl](https://github.com/etheranl)
