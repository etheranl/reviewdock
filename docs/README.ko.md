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
- **4단계 리뷰 범위 선택 및 실시간 미리보기**: **자동**(기본)·**미커밋**·**브랜치**·**최근 커밋**을 선택하고 실제 대상 범위를 즉시 확인할 수 있습니다. 스마트 **자동**은 깨끗한 `main` 브랜치에서도 `HEAD~1..HEAD`를 일관되게 지정해 리뷰어 간 범위 불일치를 방지합니다.
- **내장 Orca Markdown 리포트 뷰어**: **요약**, **리포트**, 완료된 리뷰어 행을 클릭하면 ReviewDock 패널 안에서 문서 탭(요약·에이전트별·수정·이력)과 `file:line` 에디터 점프로 바로 열람할 수 있습니다.
- **에이전트 간 구조화 결함 중복 제거 및 코드 줄 바로가기**: 구조화 `reviewdock-findings` JSON(Markdown 폴백 포함)을 파싱해 중복 결함을 병합하고 합의 배지(`2x`)를 표시하며, 사이드바에서 `file:line`을 클릭해 Orca 편집기의 해당 줄로 바로 이동합니다.
- **8개 AI 에이전트 & 로컬 카탈로그 탐색**: **Codex**, **Devin**(공급업체 → 제품군 → 추론 강도 3단계 단일 모델, 선택적 `DEVIN_MODEL` 훅), **Antigravity**, **Cursor**, **Claude**, **Pi**, **MiMo Code**, **OpenCode** 지원 및 macOS/Linux/Windows 로컬 캐시 자동 스캔.
- **영어 기준, Orca 11개 언어 자동 추종**: 영어를 기본 기준으로 삼고 Orca의 `uiLanguage`(`en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`)에 맞춰 패널·상태 표시줄·명령 응답·생성 리포트 언어를 자동 동기화합니다(`REVIEWDOCK_UI_LOCALE`로 고정 가능).
- **최대 라운드 품질 게이트**: `maxRounds`(`1–20`)와 **상한 도달 시 자동 통과**를 독립 설정. 미해결 **Medium / High**는 항상 차단하며, 상한 도달 시 중/고위험 이슈가 없으면 자동 통과 시 저위험 항목만 안내합니다.
- **실시간 진행률·2라운드+ 자동 동기화·중지 제어**: 사이드바 실행과 채팅 `/cr` 라운드 모두의 실시간 활동, 라운드, `고 / 중 / 저` 결함 수를 자동 동기화합니다. 실행 중 **중지**로 즉시 중단하고 발견된 결함을 보존하며, **초기화**는 선택 리뷰어와 현재 리뷰 상태를 함께 비웁니다.
- **선택형 직접 수정·핑퐁 방지 수렴 가드 및 패치 원클릭 되돌리기 (기본 꺼짐)**: 기본은 엄격한 읽기 전용이며, 켜도 자동 `git commit` / `push` / 브랜치 전환은 금지됩니다. 오케스트레이션 모드에서는 **모든 라운드에서 기존 대화/코디네이터 에이전트만 최소 범위로 수정**하고 배경 리뷰어는 항상 읽기 전용을 유지해 A↔B 상호 수정 핑퐁을 차단합니다. 객관적 **고/중위험** 이슈만 수정을 트리거합니다(저위험/참고는 반복 안 함). 2라운드부터는 이전 수정을 확인하고 회귀 여부를 검사합니다. 이전 라운드에 차단 문제가 있었고 그 수가 그대로이거나 늘어나면 자동 수정을 일시 중지합니다(`중단 · 결정 필요`). 이때 이전 라운드에서 수정한 파일에 차단 문제가 있으면 중지 사유를 해당 파일의 문제 재발로 표시합니다. **되돌리기**를 사용하려면 Git 작업 공간과 저장된 패치 파일 `fix-<agent>.patch`가 필요합니다.
- **간결한 영구 리뷰 요약 문서**: `~/.orca/cr-reports/` 아래에 `review-summary.md`, `LATEST-SUMMARY.md`, 누적 `HISTORY.md`를 자동 저장하여(Git 작업 트리 무오염) 컨텍스트 유실을 방지합니다.
- **네이티브 UI & 로컬 우선 보안**: Orca 다크/라이트 `--orca-*` 토큰 대응, 드래그·키보드 정렬(`↑`/`↓`/`←`/`→`), 엄격한 로컬 워크스페이스 격리, 멱등 실행 추적, `.lock` + SHA-256 기반 fail-closed 설정 저장. 외부 CDN·텔레메트리·프록시 없음.

## 스크린샷

<p align="center">
  <img src="../assets/screenshot-dark.png" alt="ReviewDock 다크 테마" width="49%" />
  <img src="../assets/screenshot-light.png" alt="ReviewDock 라이트 테마" width="49%" />
</p>

## 지원 에이전트 및 실행 기능

| 에이전트 | 직접 실행 채널 | 모델 | 추론 강도 | 속도 옵션 | 비고 |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | `orca orchestration` / `agent launch` | ✅ | ✅ | — | 로컬 Orca 카탈로그 자동 감지; Fast 모드는 클라이언트 설정 따름 |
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
- `ReviewDock: Cycle Review Preset` — 빠름 / 균형 / 정밀 순환 전환
- `ReviewDock: Refresh Model Catalog` — 로컬 캐시 및 UI 언어 새로고침

선택적 `/cr` 다중 라운드 스킬 한 줄 설치(저장소 클론 불필요):
```bash
mkdir -p ~/.agents/skills/cr
curl -fsSL https://raw.githubusercontent.com/etheranl/reviewdock/main/skills/cr/SKILL.md -o ~/.agents/skills/cr/SKILL.md
```

## 설정 파일 및 경로

| 경로 / 변수 | 설명 |
| --- | --- |
| `~/.orca/cr-models.json` | ReviewDock 영구 설정(리뷰어, 모델/추론/속도, 프리셋, 배치, 라운드 정책). |
| `~/.orca/cr-reports/<project>/<runId>/` | 실행별 격리 디렉터리(`run-meta.json`, `spec-<agent>.md`, `<agent>-review.md`). |
| `REVIEWDOCK_UI_LOCALE` | 특정 언어를 고정하고 싶을 때 사용하는 선택적 환경 변수(예: `ko`, `en`, `zh`, `ja`). |

## 권한 및 개인정보 보호

Orca `trusted-worker` 플러그인으로 최소 권한 2가지만 요청합니다:
- `workspace:read` — 포커스된 로컬 워크스페이스를 정확히 식별하기 위함.
- `workspace:write` — 상태 표시줄 클릭 시 오른쪽 사이드바를 토글하기 위함.

Devin 카드의 **새 터미널에 자동 적용**은 공식 `devin` 실행 시 `DEVIN_MODEL`만 전달하며 전역 설정 변경이나 프록시 주입을 하지 않습니다.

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
