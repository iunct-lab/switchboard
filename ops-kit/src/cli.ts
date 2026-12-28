#!/usr/bin/env bun
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { BACKLOG_USAGE, githubWait, parseTriageArgs, reportGithubFailure, readRecords, repoName, runBacklog, triageUsage } from "./backlog-client.ts";
import { JOB_USAGE, runJob } from "./job-client.ts";
import { PBI_CONFIRM_USAGE, runPbiConfirm } from "./pbi-confirm.ts";
import { DRIVE_USAGE, runDrive } from "./drive-client.ts";
import { runTask, TASK_USAGE } from "./task-client.ts";
import { bootstrap } from "./bootstrap.ts";
import { defaultConfig, fileSizeOf, findConfig, loadConfig, loadPublicSync, mergeGateOf, wordCheckOf, projectOf, publicCopyRefusal, reviewInstallOf, resolveProject, sectionName, sharedFilesOf, type OpsConfig } from "./config.ts";
import { postGithubCall } from "./gh-calls.ts";
import { realGh, repoOf, type GhClient } from "./gh.ts";
import { exportCopy } from "./export-copy.ts";
import { resolveReviewThread } from "./forge-github.ts";
import { readReplyFile, replyThreads } from "./review-reply.ts";
import { forgeTargetOf, originOf, remoteOf } from "./forge.ts";
import { createGitlabMr, gitlabMrDiscussions, resolveGitlabDiscussion, runGlab, startGitlabDiscussion, viewGitlabMr, type Sh } from "./forge-gitlab.ts";
import { withHeavySlot } from "./heavy.ts";
import { IDLE_KILLED_LINE, IDLE_SECONDS_MAX, runIdle } from "./idle-run.ts";
import { parseWaitArgs, runWait, WAIT_USAGE } from "./wait.ts";
import { checkCompared, comparePrompt, leftoverRequests, parseCompared } from "./review-compare.ts";
import { attackPrompt } from "./review-attack.ts";
import { arbiterPrompt, checkRulings, roundOutputs } from "./review-arbiter.ts";
import { exhaustPrompt, isPlace } from "./review-exhaust.ts";
import { isReviewer, REVIEW_RULES, REVIEWER_NOTE, type Reviewer } from "./review-note.ts";
import { addedLines, handledFindings, oldPathHits, oldPathsItem, oldPathsReport, type Hit, type InlineComment } from "./review-material.ts";
import { prepareReview, type PrepIo } from "./review-prep.ts";
import { formatLint, lint } from "./lint.ts";
import { KNOWN_FAILURES_FILE, parseKnownFailures } from "./known-failures.ts";
import { findIssueRefs, publicFiles } from "./issue-refs.ts";
import { pullMain } from "./pull-main.ts";
import { modelLine, NO_JOB_MODEL, postReview } from "./review-post.ts";
import { gitIn, pushRebased } from "./push-rebased.ts";
import { depsCheck } from "./deps-check.ts";
import { realDepsCheckDeps } from "./deps-check-io.ts";
import { check, spawnRun, sync, withStaleNote } from "./public-sync.ts";
import { wordCheck } from "./word-check.ts";
import { runFileSize } from "./file-size.ts";
import { runOutline } from "./outline.ts";
import { runOutlineBuild, runOutlineRedraw } from "./outline-run.ts";
import { runOutlineCompare } from "./outline-compare.ts";
import { runFileDups } from "./outline-dups-file.ts";
import { formatHotspots, gitHotspots, hotspotsJson, sharedCandidates, sharedMarks, storedNamed } from "./hotspots.ts";
import { checkRequestBody, createRequest } from "./request.ts";
import { scanIssues } from "./scan.ts";
import { findSecrets, hostAws } from "./secrets.ts";
import { setField, UsageError } from "./set.ts";
import { parseLabels, syncLabels } from "./labels.ts";
import { reconcileProject, triage } from "./triage.ts";

const SCAN_TEXT_USAGE = `  scan-text <file|->
      文（ファイル、- は標準入力）に認証に使える値（device code、承認 URL、トークン、鍵、アカウント ID、ホストの AWS の設定のプロファイル名・SSO のセッション名など）が無いか検査する
      出力は <file>:<行>: <種類>。値は出さない。exit 0 = 無い、1 = ある、2 = 読めなかった。設定ファイルは要らない`;

const ISSUE_REFS_USAGE = `  issue-refs [<path>...]
      コードのコメント（//・/* */・SQL の --・シェルや YAML の #・HTML の <!-- -->）とテストの名前（test / it / describe の第 1 引数。test.skipIf(x)(…)・test.each(rows)(…) のような修飾子の後ろの呼び出しなら、その呼び出しの第 1 引数）にある Issue 番号 #N を出す。文字列のデータ・色コード・URL の # は見ない。*.md と画像などは見ない
      <path>（リポジトリの top からのファイルかディレクトリ）を渡せばその下の git のファイル、渡さなければ設定の publicSync の include / exclude が選ぶファイル
      出力は <path>:<行>: <行の文>、最後に hits: <当たり> / files: <読んだファイル>。exit 0 = 無い、1 = ある、2 = 読めなかった（設定・git の失敗）`;

const WORD_CHECK_USAGE = `  word-check [--source <ref> | --worktree]
      公開に出すツリー（public-sync と同じ関数で作る）に、設定の wordCheck.wordsFile の語（export-copy と同じ関数で、大文字小文字を区別せず、パスと行。部分一致なので <語>Listed も ws_<語> も当たり。lockfile の integrity の値（sha512- と続く 88 字）は数えない。本文は UTF-8、先頭の印があれば UTF-16 で読み、ほかに NUL を含むファイルはパスだけ）がいくつあるかを数え、wordCheck.baseline と比べる。何も書き換えない
      baseline より多ければ当たり（<path>:<行>: <語>）を全部出して exit 1。少なければ baseline を下げる設定の直し方を出して exit 0。同じなら exit 0
      設定（ops.config.json）が無い・wordCheck が無い・語のファイルが無い（公開側の写しなど）ときは何も検査せず exit 0。--source の既定は HEAD（publicSync もそのコミットのものを読む）、--worktree は未コミットの変更を含む作業ツリー。ファイルは git のオブジェクトから読む（export-ignore のファイルも数え、リンクは辿らない）。exit 2 = 設定が読めない・JSON でない、語のファイルがリポジトリの中のファイルでない、git の失敗`;

const FILE_SIZE_USAGE = `  file-size
      設定の fileSize（ops.config.json）の roots の下で extensions の拡張子のファイルの行数を数え、sourceLimit（ソース）・testLimit（テスト。名前に .test. か .spec. がある、_test.<拡張子> で終わる、test_ で始まる）を超えたものと、fileSize.stillOver（上限を超えたまま残すファイルの行数）との違いを warning: file-size: の行で出す。stillOver は下がるだけ: base（FILE_SIZE_BASE_REF、無ければ origin/HEAD、無ければ origin/main）の ops.config.json の一覧と比べ、足す・上げるを警告する（base に ops.config.json か fileSize が無ければ空の一覧と比べる）。FILE_SIZE_BASE_LIST（JSON）があればそれと比べる。警告だけで止めない（exit 0）
      base を読めない・その一覧が JSON でない・FILE_SIZE_BASE_LIST が形の違う JSON のときは理由を 1 行出して exit 1。設定が無ければ skipped の 1 行で exit 0。設定が OPS_KIT_CONFIG から来たとき（チェックアウトに ops.config.json が無い）は base と比べず、そう 1 行出して exit 0。exit 2 = 設定が読めない・roots が読めない
`;

const OUTLINE_USAGE = `  outline compare <stateA> <stateB> [--gold <file>]
      2 回の outline build の --state の units（確かめ済みの事実）を、事実の鍵（書き込みは <ファイル>#<行き先>、設定は <ファイル>#<鍵>）で比べ、題のある節は同じファイルの中で同じ題か行の差が 3 以内のものを 1 対 1 に対応づけて比べ、種類ごとに両方にある数・どちらかにある数・一致率を出す。--gold は手で作った答え（{"<ファイル>": {"req": [[行き先, 行], …], "opt": […]}}）と比べ、req の行き先が無い漏れと、req も opt も無いのに書き込みがある誤りを数えて名指す。数字だけを出し exit は 0（読めなければ 2）
  outline render --skeleton <file> --counts <dir> --out <file.html> [--sha <sha>] [--at <ISO 8601>]
      骨組み（--skeleton の JSON: 範囲ごとの入口の列挙）と数え上げの結果（--counts の dir の範囲ごとの <範囲の id>.json）から、全体像の HTML を 1 ファイルで書く（構成・受け取り場所ごとの数・アウトプットの一覧・設定・生成の記録の 5 章）。骨組みの入口（画面の経路・画面から呼ばれないデーモンの経路・スクリプト）が、その範囲の数え上げのどのアウトプット・操作・設定にも入っていなければ、HTML を書かず漏れを 1 行ずつ出して exit 1。構成図は骨組みの architecture（骨組みのファイルからの相対パス）の HTML の断片を読むだけで、無ければ「構成図なし」。ランナーは呼ばない。設定ファイルは要らない。exit 0 = 書いた、1 = 漏れ、2 = 使い方の誤り・読めない・形が違う
  outline build [--repo <dir>] [--ref <tag|sha>] --out <file.html> [--runner claude|codex] [--model <name>] [--parallel <n>] [--passes <n>] [--state <dir>] [--usage <file.jsonl>] [--result <file.json>] [--attach] [--dups] [--resume <state dir>] [--unit <file>]...
      版（--ref。省けば手元の一番新しい v* のタグ。fetch はしない）の ops.config.json の outline.skeleton を、その版の作業フォルダで実行して骨組みを取る。骨組みの単位（ファイル 1 つと問い 1 つ）ごとに、ランナー（読み取り専用）に確かめ済みの事実を取らせ（既定 --passes 2 回、割れたものだけ確かめ直す）、範囲ごとに組み、render と同じ検査で入口の漏れを見て HTML を 1 回で書く。失敗した単位・漏れは HTML を書かずに名指す。毎回作り直す: 前の回の答えは読まず、答えは --state の dir（既定は --out の隣の outline-state。空でない dir は exit 2）に残る。--resume <止まった回の state dir> は、その回の run.json（sha が今の版と同じときだけ。違えば exit 2）を見て、その回の答えを --state に写してから続ける（ref は --ref を省けば run.json の版。元の dir は変えない）。答えの鍵（単位の指示の版とファイルの中身）が今と同じ単位は聞き直さず、指示が変わった単位と答えの無い単位だけを聞く（変わった単位の古い答えは --state から消す）。まとめ・作る者と設定・二重の判定は毎回聞き直す。出力の units new / resumed で数える。--model はランナーのモデル（無ければ ops.config.json の outline.model）。--parallel は同時に聞く単位の数（既定 4）。構成図は outline.architecture の断片。--usage は各回のランナーの利用量を 1 回ずつ jsonl に追記する（claude は result 行、codex は turn.completed 行。仕事の利用料を Ledger に入れるため。読み取りには使わない）。--result は HTML を書き切った直後に版の名前（{"name": タグか sha の先頭 12 字}）を書く。--attach は --ref がタグのとき gh release upload で添付する（--clobber）。ランナーは重い処理の枠を持たずメモリだけ待つ（heavy --memory-only）。--dups は HTML を書いた後に、同じ事実を出すアウトプットの組と同じことを決める設定の組を作って確かめ、--state の dups/latest.json に書く（HTML には入れない。毎回判定し直す。確かめの失敗は exit を変えず、出力に数を出す）。exit 0 = 書いた、1 = 漏れか失敗、2 = 使い方の誤り。--unit <骨組みの単位のファイル>（繰り返せる）は名指したファイルの単位だけを聞き、答えを --state の units に書いて終える（--out と --result には何も書かない。漏れの検査・まとめ・作る者と設定はしない。exit 0 = 全部答えた、1 = 失敗した単位あり）。run.json に名指しが残り、--resume はそれを引き継ぐ。骨組みに無い名前、--resume との併用、一部の単位だけの回（続きを含む）の --attach と --dups は何も聞かずに exit 2
  outline render --state <dir> --out <file.html> [--repo <dir>]
      済んだ build の state（page.json: 生成の時刻・sha・記録・数え上げ）と run.json の版の骨組み・構成図から、ランナーを呼ばずに同じ HTML を書き直す。page.json が無い・読めないときは名指して exit 2
  outline file-dups --state <dir>
      --state（必須。outline build の --state と同じフォルダ）の dups/latest.json から上げる二重の組を選び、まとめて 1 件の要望（題「二重の検査: <YYYY-MM-DD>」、Status Backlog）を request で起票する。開いている二重の要望か、やらない（not planned）で閉じた二重の要望の「- 出る所:」と同じ組は除く（完了で閉じたものは除かない）。最後の行に「要望: …」を出す。exit 0 = 起票した・上げる組なし、2 = 使い方の誤り・latest.json か既出を読めない（起票しない）・起票できなかった`;

const HOTSPOTS_USAGE = `  hotspots [--days <n>] [--top <n>] [--workspace <id>] [--json <file>]
      既定の枝（origin/HEAD、無ければ HEAD）のコミットのうち、過去 <n> 日（既定 30）のものを、ファイルごとに触ったコミット数の多い順に出す（マージのコミットは数えない）。コード・テスト・文書（*.test.* と test/・tests/・__tests__/ の下がテスト、*.md と docs/ の下が文書、ほかがコード）を節ごとに上位 <n>（既定 20）行まで。変更行は追加 + 削除（バイナリは 0）。名前の変わったファイルは新しい名前で数える
      sharedFiles（設定、無ければ空）に入っている行には [shared] を付ける。sharedFiles に無く、コードの上位の行のうち 1 コミットあたりの変更行の中央値が 5 行以下のものは候補として別に出す（条件は出力の最後の 1 行）
      Tasks と並列: アプリに保存した Task（type:task の Issue）のうち、過去 <n> 日に作られたものが、そのファイルを名指しした数（並列ガードと同じ読み方。検証・完了条件の節に書いたパスは数えない）。並列の * は、名指した Task のうち 2 つ以上が同じ時期に開いていたもの（作った時刻から閉じた時刻まで、閉じていなければ今まで、が重なる）。アプリの保存が無いとき（BACKLOG_URL が無い、取り込んでいない、届かない）は理由を 1 行出し、この 2 列を出さずに git の集計だけを出す（exit は変わらない）。GitHub は呼ばない。--workspace <id> は保存する workspace（既定はこのリポジトリ、BACKLOG_WORKSPACE）
      --json <file>: 表と同じ行を JSON で書く（Tasks・concurrent は保存が無いとき null、理由は namedReason）。数えるだけで何も止めない。exit 0 = 出した、2 = 使い方の誤り・git が読めない
`;

const DEPS_CHECK_USAGE = `  deps-check [--file-request]
      依存の脆弱性（bun audit / pip-audit）・major の遅れ・現在の版の公開から 90 日以上（bun outdated・bun info / uv lock --upgrade --dry-run・PyPI）を検査して表にする。bun.lock のあるリポジトリと、uv.lock のあるディレクトリ（root に限らない）向け。両方あれば表は 1 つで、場所の列で分ける
      既出（開いた PR のうち bun.lock / package.json / uv.lock / pyproject.toml を変えるものが扱っている依存）は表から除く。「## 更新の条件」は道具の既定の文に、設定の depsCheck.extraConditions を足す
      --file-request: 当たれば題「依存の更新: <YYYY-MM>」の要望を 1 件起票し（同じ題の開いた要望があればコメントで足し、送信待ちで番号が無ければ足さない）、最後に「要望: …」の 1 行を出す
      exit 0 = 当たらない、1 = 当たった、2 = 道具が走らなかった・要望を出せなかった`;

const USAGE = `使い方: bun ops-kit/src/cli.ts <command> [--config <ops.config.json>] ...

  set <issue> <field> <value>
      Issue 1 件の Project フィールドを 1 つ設定する（単一選択 / 数値 / テキスト / 日付）。Project に無ければ追加する
      例: set 16 Status Ready / set 16 "Story Points" 5
      BACKLOG_URL がある（アプリの Task の中）なら GitHub に書かずアプリに保存する（backlog set / backlog triage と同じ。triage も）
  ${triageUsage(true)}
      Issue を Project に入れ、Priority /（Phase）/ Status と親（Task の親 PBI）を設定する
      <phase> は設定に fields.phase があるときだけ読む。省くか "" なら Phase は触らない。<parent> を飛ばすなら "" を渡す。<status> の既定は Backlog
  reconcile-project [--dry-run]
      open の Issue / PR のうち Project に無いものだけを追加する（フィールドは付けない。既にある item は触らない）。
      Actions の project-autoadd が動かないときの代わり。--dry-run は追加するものを出すだけ
      BACKLOG_URL がある（アプリの Task の中）なら GitHub を読み書きせず exit 1（--dry-run も）。取り込み済みの要望・PBI・Task 1 件なら backlog triage、ほかは Task の外で回す

  lint [--no-project] [--fresh] [--issue <PBI>]
      open の PBI / Task / 要望が記載規約（設定の sections とキットの Story Points の尺度）を満たすか検査する。1 つのクエリ（100 件ずつ）で読む
      BACKLOG_URL がある（アプリの Task の中）なら GitHub ではなくアプリの保存値を読む（Project はアプリがその workspace に読むもの）。
      --fresh: その前にアプリに送信と取込みをさせる。アプリが GitHub に届かなければ保存値を検査し「GitHub 未同期」を出す。
      アプリに届かない・未取得は 2（gh には切り替えない）
      exit 0 = 合格、1 = 違反あり、2 = 検査できなかった（取得の失敗、形の違い、Project が見つからない）
      --no-project: Project（Story Points / Status）を見ない。gh に project の権限が無い環境用
      --issue <PBI>: その PBI と子の Task の違反だけで exit を決める（Ready の判定用）。開いた PBI でなければ 2
      GitHub 連携の無い workspace（BACKLOG_WORKSPACE があり GH_REPO が無い）で ops.config.json が無ければ、雛形 ops-kit/template/ops.config.json の値で検査する

  bootstrap <title> [--dry-run]
      Project を用意する（設定の Project、無ければ同じ題の Project、それも無ければ作る）。設定の Priority /
      （Phase）の単一選択と数値の Story Points のうち、無いフィールドを作る。何度実行してもよい
      Status の選択肢は、この実行で作った Project にだけ Backlog / Ready / In progress / In review / Done を入れる（既存の
      Project の Status を書き換えると全 item の Status が消えるので、足りない選択肢を出すだけ）。ビューは UI で作る
      BACKLOG_URL がある（アプリの Task の中）なら GitHub を読み書きせず exit 1（--dry-run も）。Task の外で回す（新しいリポジトリは new-repo スキルの手順）
  request <title> <body-file>
      要望 Issue（type:request）を本文のファイルから作り、Project に Status Backlog で入れる。設定の sections.request の
      節が本文に無ければ作らない。BACKLOG_URL がある（アプリの Task の中）なら gh で作らず backlog create でアプリに保存する

${BACKLOG_USAGE}
${JOB_USAGE}
${PBI_CONFIRM_USAGE}
${DRIVE_USAGE}
${TASK_USAGE}

  pull-main
      main の作業ツリー（git worktree list の最初）を upstream に fast-forward する。fast-forward できない・未コミットの変更が取り込むファイルと重なる・detached・upstream 無しは何も変えず理由を出して exit 1、fetch できない・Git でないは exit 2。設定ファイルは要らない
  sync-labels [<file>] [--dry-run]
      リポジトリのラベルを <file>（既定 .github/labels.yml）に合わせる。無いものを作り、色・説明が違うものを直す。
      <file> に無いラベルは消さない。--dry-run は変えるものを出すだけ。設定ファイルは要らない
      BACKLOG_URL がある（アプリの Task の中）なら GitHub を読み書きせず exit 1（--dry-run も）。Task の中で反映するなら env -u BACKLOG_URL ops-kit sync-labels
${SCAN_TEXT_USAGE}
${ISSUE_REFS_USAGE}
${WORD_CHECK_USAGE}
${FILE_SIZE_USAGE}
${HOTSPOTS_USAGE}
${OUTLINE_USAGE}
  scan-issues [<owner/name>] [--since <ISO 8601>] [--recheck <URL>]...
      リポジトリの Issue・PR の題と本文、コメント、PR のレビューコメントとレビュー本文を全部、同じ検査に通す。出力は <URL>: <種類>（<行> 行目）と、最後に hits: <当たり> / scanned: <読んだ文の数>
      --since はその時刻より後に更新されたものだけを読む。--recheck は前回の当たりの場所（URL）を差分の外でも読み直す（何回でも）
      exit 0 = 無い、1 = ある、2 = 検査できなかった（取得の失敗）。<owner/name> を省くと GH_REPO、無ければ origin。設定ファイルは要らない

  public-sync [--source <ref>] [--dry-run] [--adopted] [--adopt-baseline] [--major] [--target-url <url>]
      main のツリーだけを（履歴なしで）公開リポジトリへ送る。公開先・送るもの・外すファイル・書き換えるファイルは設定の publicSync だけを読む
      設定は送るツリー（--source）のものを読む。初回は main へ根のコミット、2 回目からは sync/<タグ> の PR を開いて自分でマージし、題が版なら Release を付ける。
      Private のリポジトリ名・ホームパス・個人のメールアドレス・秘密の形の値（変わる行）があれば送らない。前回より古い --source は送らない。--dry-run は送らず結果だけ出す
      --adopted: 公開側だけの変更を Private に取り込み済みとして、置き換えて送る。--source の既定は origin/main
      --adopt-baseline: independent で、公開済みで台帳の無い公開先の今の公開 main を、変えずに v0.1.0 にする（--source は公開 main のツリーの元のタグ。設定は origin/main のものを読む）
      --major: independent で、公開版の major を 1 つ上げる利用者の宣言。無ければ開発側の major は公開側で minor になる（--adopt-baseline とは組めない）
      exit 0 = 送った / 送るものが無い / dry-run、1 = 止まった（理由は stderr）、2 = 使い方の誤り
  public-sync --check [--source <ref>]
      送らずに、公開に出すツリーを同期と同じに組み立てて、Private のリポジトリ名・ホームパス・個人のメールアドレス・秘密の形の値（全ファイル。ホストの AWS のプロファイル名・アカウントは、ホストの設定があるときだけ）を検査する（CI 用。公開側に触らない）。--source の既定は HEAD
      exit 0 = 無い（origin が publicSync.target の公開側の写しでは検査しない）、1 = ある、2 = 使い方の誤り

${DEPS_CHECK_USAGE}

  mr create --source <branch> --target <branch> --title <t> --body-file <f|->
  mr view <iid> | mr discussions <iid>
  mr note <iid> --body-file <f|-> [--path <file> --line <n>]
  mr resolve <iid> <discussion id>...
      ops.config.json の forge が gitlab のリポジトリで、GitLab の標準の MR・discussion を glab で使う（ブランチは git で push しておく）。
      view / discussions は JSON を出す。note は --path / --line があれば差分のその行に discussion を始める。本文に認証に使える値があれば送らない。
      github のリポジトリでは何もせず exit 2（PR は gh を使う）。exit 0 = できた、1 = GitLab が断った・resolve にならなかった、2 = 使い方の誤り
  pr resolve-thread <thread id>...
      PR のレビュースレッドを resolve する（GraphQL の resolveReviewThread だけ。id は PRRT_ で始まるもの）。
      id の形が違えば何もせず exit 1。resolve にならなかったスレッドがあれば exit 1。設定ファイルは要らない
  pr reply-threads <PR> --file <path>
      振り分けが済んだ指摘への返信と resolve をまとめて送る。--file は JSON の配列 [{"comment": <指摘のインラインコメントの id>, "body": "<返信>", "resolve": true|false}]
      （body が無い行は resolve だけ。body も resolve も無い行は入力の誤りで exit 2）。返信するスレッド 20 件ごとに GraphQL の要求 1 回
      （addPullRequestReviewThreadReply と resolveReviewThread だけ）。スレッドが見つからない・返信が付かない・resolve にならなかった comment は名指しして exit 1（ほかは送ったまま）
  pr post-review <PR> --who <runner> --file <path> [--mark review|attack] [--note <text>] [--job <id>]
      レビュアーの出力（--file）を PR に転記する。差分の中の行の Findings は 1 件のレビュー（POST pulls/<n>/reviews）に全部載せ、
      要約（1 行目 [<runner>] <mark><note>、2 行目 model、差分外の行の指摘、### Intent and design 以降）は PR のコメント 1 件。書き込みは合わせて 2 回
      レビューが 422 で断られたら、全部の指摘を要約に回す。差分の中の指摘が 0 件ならレビューは送らない。--job は model の行を読む仕事（無ければ「不明」）
  pr push-rebased
      自動の rebase が解けなかった枝を手で rebase した後、今の枝だけを origin の同名の枝へ --force-with-lease で push する（引数なし）。
      今の枝が既定の枝（origin/HEAD。読めなければ main と master）か枝の無い HEAD なら push せずに exit 1。push が断られても exit 1
  heavy [--memory-only] [--name <名前>] -- <コマンド…>
      重い処理（ローカル CI、全テスト、偽のデーモン + headless Chrome など）の枠をマシンで 1 つ取ってから
      コマンドを動かす。枠が全部埋まっている間と、空きメモリ（MemAvailable）が下限を下回る間は待ち、理由（枠を持つ処理の名前・cwd・
      開始時刻、空きメモリ）を 1 行出す。上限は ~/.config/ops-kit/heavy.json（{ "max": 1, "minFreeMb": 1536 }。無ければこの既定値）、
      枠は ~/.local/state/ops-kit/heavy/ で、どのリポジトリから呼んでも同じ枠を取り合う。--name の既定はコマンドの先頭 3 語。
      --memory-only は枠を取らず、空きメモリが下限を下回る間だけ待つ（レビューのセッションなど、短くて枠を待たせたくない処理）。
      設定ファイル（ops.config.json）は要らない。exit = コマンドの exit、127 = 起動できない、2 = 使い方の誤りか heavy.json の誤り
  review-note <codex|claude|rules>
      レビュアーとして起動するランナーに、レビューの指示の後ろに足す文（そのランナーの動き方: 読み取り専用のサンドボックス / plan モード。続けて、
      どのレビューにも共通の決まり: 指摘の重さの定義・処理済みの指摘の扱い・古い前提の一覧の使い方）を出す。rules は共通の決まりだけ（サブエージェントのレビュー用）。
      アプリに仕事として頼むレビューにはアプリが同じ文を足すので、直接走らせるときだけ使う。設定ファイルは要らない。exit 2 = 使い方の誤り
  review-attack prompt
      攻める側のレビュー（実装したのとは別のランナーが、差分が変えた入口ごとに認証・認可・宛先・形式・利用者の承認のどの検査が無いかを読む）の指示を出す。
      攻撃の手順（シナリオの列・ペイロード・コマンドの全文）は書かせず、無い検査・入れる場所・既存の防御を書かせる。出力は ### Findings / ### Entries read / ### Verdict。設定ファイルは要らない。exit 2 = 使い方の誤り
  review-arbiter prompt <_review のフォルダ>
  review-arbiter check <ファイル>
      割れた指摘・実装者がコミットを積まずに閉じた blocker・should-fix・出し切りの回の指摘を 1 回で裁定する監督者のサブエージェントのための道具。prompt は指示（材料 _review/ だけを読み PR を読み直さない・観点が見られたか・指摘ごとに書かれたルールで裁定・拠れるルールが無ければ実装者の側。Not fixed: の指摘は、実装者が直すなら裁かず、コミットを積まずに閉じたなら裁く）を出す（引数は _review のフォルダ。その中の各回の出力の名前を挙げる）。
      出力は ### Rulings（- [implementer|reviewer|in|out] path:line — rule: <path:line か節の名前|none>。in・out は出し切りの回の指摘で、受け入れ条件・守る条件の内か外か）と ### Viewpoints（観点ごとに covered|missing）。
      check は出力を読み、rule が none の reviewer・in の行と、implementer・out の行は閉じた側として読む。reviewer・in の側の行か missing の観点があればその行を出して exit 1、無ければ exit 0、節が無い・読めない行があれば exit 2（使い方の誤りも 2）。設定ファイルは要らない
  review-exhaust prompt <path:line>... <前の指摘のファイル>
      同じ論点に「直っていない」が 2 回目に付いたとき、その論点の場所（1 つ以上。同じ論点の別の行を前の回が挙げていれば全部）の残りの壊れるケースを全部（落ちるテストつきで）と、1 つの作りの変更で無くせる案を出させる回（ops-kit job request review --as exhaust）の指示を出す。<path:line>... は論点の場所、ファイルは前の回のその論点の指摘の行（指示にそのまま載せる）。PR 全体は読み直させず、場所の関数・呼び元・読む値だけを見させる。出力は主レビューと同じ ### Findings（Disputes: / Not fixed: は付けない）と ### Approach（無ければ - none）。設定ファイルは要らない。exit 2 = 場所の形が違う・場所が無い・ファイルが読めない・使い方の誤り
  review-compare prompt
  review-compare check <ファイル>
  review-compare leftovers <ファイル> --source <経路> --out <ディレクトリ>
      収束しないレビューで、残る指摘を 1 件ずつ main と読み比べる回のための道具。prompt は主レビュアーに渡す指示（5 つの分類 REGRESSION / NEW-FEATURE-GAP /
      IMPROVED-BUT-INCOMPLETE / SAME / OWNER-DECIDED、1 指摘 1 行の形、末尾の判定）を出す。check は出力の「### Compared with main」の節を読み、
      後退があれば後退の行を出して exit 1、無ければ exit 0、節が無い・分類の読めない行があれば exit 2（使い方の誤りも 2）。設定ファイルは要らない
      leftovers は後退でない行を触る場所の領域ごとの要望の本文 <n>.md と題の一覧 titles.tsv にして --out に書く（Issue は作らない）。
      --out が新しいか空のディレクトリでなければ（ファイルも）書かずに exit 2。後退でない行が無ければ何も書かず exit 0
  review-handled <PR> [--kind review|recheck]
      前の回までの指摘と、それぞれの処理（スレッドの返信と「## レビュー対応」の要約）を Markdown で出す。修正後の見直しと再チェックのレビュアーに渡す材料。
      処理した指摘がまだ無ければ何も出さない。--kind recheck は、前の再チェックの要約が PR にあるとき（2 回目以降）だけ出す。設定ファイルは要らない
  old-paths list <base> <語>...
  old-paths check <base> <PR 本文のファイル>
      変更が意味を変える語（関数・値・記録の鍵の名前）を使う既存の箇所を、<base>...HEAD の差分が足した行を除いて挙げる（git grep。語は固定の文字列）。
      list は PR 本文に貼る「古い前提を持つ既存の箇所」の項目を出す（base を HEAD にすれば差分なしで全部。Task を切るとき・修正が値の意味を変えたとき）。
      check は本文の項目の語で探し直し、一覧に無い箇所を出す（レビュアーに渡す材料）。設定ファイルは要らない
      exit 0 = 出した / 一覧が揃っている（「なし」も）、1 = 一覧に無い箇所がある・項目が無い、2 = 使い方の誤りか git の失敗
  review-prep <PR> --out <dir>
      主レビューの材料を作る（cross-runner-review の「1. 材料を用意する」と同じ中身）。PR の head の枝を <dir> に clone して依存を準備し（設定の reviewInstall。無ければ流さない）、
      <dir>/_review/ に pr.md・diff.patch・task.md・pbi.md・design-rules.md・design-docs.txt・handled.md・old-paths.md・prep.md、マージ判定のあるリポジトリでは scope.md・viewpoints.md・request.md、
      指示の prompt.md（スキルの heredoc を読んで描く）を書く。<dir> は先に消す。ローカルの変更は扱わない。ランナーも起動しない
      exit 0 = 作った、1 = 作れない（理由を 1 行）、2 = 使い方の誤り
  idle-run --idle <秒> [--] <コマンド…>
      コマンドを自分のプロセスグループで動かし、stdout / stderr のどちらにも <秒> 出力が無ければグループごと切る。総時間の上限は無い。
      出力はそのまま流す。設定ファイルは要らない。exit = コマンドの exit、124 = 切った（理由を stderr に出す）、127 = 起動できない、2 = 使い方の誤り
  ${WAIT_USAGE}
      判定コマンドが exit 0 になるまで --interval 秒（既定 5）おきに繰り返して待つ。何を待つか（--for）・上限（--timeout）・切れたときの動作（--on-timeout）は
      必須で、無ければ動かない。--progress のコマンドの出力が --stall 秒変わらなければ（相手が止まっている）、上限より前に切る。
      アプリの Task の中では待っている内容と上限がアプリの画面に出て、fail で切れた待ちは利用者に知らされる。設定ファイルは要らない。
      exit 0 = 判定が成功した / proceed で切れた（理由を stderr に出す）、124 = fail で切れた、127 = 判定コマンドを起動できない、2 = 使い方の誤り
  export-copy <dest> --words-file <file>
      キットを読めないリポジトリ（公開リポジトリなど）が同梱するコピーを <dest> に作る（テストを除くコード、skills、bin、
      README。<dest>/KIT_VERSION に元のコミットと日時）。--words-file で指定した固有語のリスト（キットの外）の語が 1 件でもあればコピーを消して exit 1
      <dest> は無い・空・前のコピー（KIT_VERSION がある）のどれか。前のコピーは置き換える。設定ファイルは要らない

--config を省くと、今のディレクトリから上へ ops.config.json を探す。見つからなければ、環境変数 OPS_KIT_CONFIG が指すファイル（同じ形）を使う: リポジトリに設定を置かないときに、キットを呼ぶ側がファイルの場所を渡す。
リポジトリに ops.config.json があればそれだけを使い、2 つをキーごとに混ぜない。publicSync はリポジトリのファイルからだけ読む。
Project URL は環境変数 <envPrefix>_PROJECT_URL、設定の省略可能な projectUrl、同名のリポジトリ変数（gh variable get）の順で読む（持ち主もその URL から）。<envPrefix>_PROJECT_OWNER は持ち主だけを変える。リポジトリは GH_REPO、無ければ origin。

設定ファイルの例（ops.config.json）:
`;

const IN_TASK_WAY = {
  "reconcile-project": "Project への追加はアプリの送信（addProjectV2ItemById）が行います。取り込み済みの要望・PBI・Task なら 1 件ずつ ops-kit backlog triage で入れられます。type ラベルの無い Issue（取り込まれない）と open の全部は Task の外で reconcile-project を回してください",
  bootstrap: "Project の用意は Task の外で実行してください（まだ workspace の無い新しいリポジトリは new-repo スキルの手順で BACKLOG_URL を外して回します）",
  "sync-labels": "ラベルはアプリの保存値と関係なくリポジトリを直接直すものなので、BACKLOG_URL を外して回してください: env -u BACKLOG_URL ops-kit sync-labels",
};
const IN_TASK_REFUSED = (cmd: keyof typeof IN_TASK_WAY) => `${cmd}: アプリの Task の中（BACKLOG_URL あり）では GitHub に直接書きません。${IN_TASK_WAY[cmd]}`;

/** The merge gate's script and the directory it runs in (the one with `ops.config.json`); null when there is no `mergeGate`. */
function gateScriptOf(cwd?: string): { dir: string; script: string } | null {
  const script = mergeGateOf(cwd);
  if (script === null) return null;
  try {
    return { dir: dirname(findConfig(undefined, cwd)), script };
  } catch {
    return null;
  }
}

/**
 * The repository `public-sync --check` looks for: GH_REPO, else origin. Not gh's chosen remote nor gh itself (as `repoOf`
 * reads): a default pointed at the public copy would make the check skip a private tree.
 */
function checkedRepo(env: Record<string, string | undefined>): string {
  const fromEnv = env.GH_REPO?.replace(/^https?:\/\/[^/]+\//, "").replace(/\.git$/, "").split("/").slice(-2);
  if (fromEnv?.length === 2) return fromEnv.join("/");
  const url = Bun.spawnSync(["git", "remote", "get-url", "origin"], { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" }).stdout.toString().trim();
  const m = /github\.com[:/]([^/]+)\/([^/\s]+?)(\.git)?\/?$/.exec(url);
  if (!m) throw new Error("リポジトリが分かりません（GH_REPO を設定するか、origin が GitHub の clone で実行してください）");
  return `${m[1]}/${m[2]}`;
}

/** The calls of ops-kit's own gh that are being told to the app; the process waits for them before it ends. */
const posting: Array<Promise<void>> = [];
const postingGh = () => realGh(undefined, (m) => void posting.push(postGithubCall(m, process.env)), process.env.BACKLOG_URL ? { waiting: () => githubWait(process.env), report: (kind, until) => reportGithubFailure(process.env, kind, until) } : undefined);

export async function main(argv: string[], gh: GhClient = postingGh(), out: (s: string) => void = console.log, err: (s: string) => void = console.error, sleep: (ms: number) => Promise<void> = Bun.sleep, env: Record<string, string | undefined> = process.env, glab: Sh = runGlab): Promise<number> {
  const args = [...argv];
  let configPath: string | undefined;
  const at = args.indexOf("--config");
  if (at >= 0) {
    configPath = args[at + 1];
    if (!configPath) return usage(err, "--config にパスを渡してください");
    args.splice(at, 2);
  }
  const [command, ...rest] = args;
  if (!command || command === "--help" || command === "-h" || command === "help") {
    out(USAGE + readFileSync(join(import.meta.dir, "../fixtures/config-with-phase.json"), "utf8"));
    return command ? 0 : 1;
  }
  if (command === "export-copy") {
    const [dest, flag, wordsFile, ...extra] = rest;
    if (!dest || (flag !== undefined && (flag !== "--words-file" || !wordsFile)) || extra.length) return usage(err, "export-copy <dest> --words-file <file>");
    try {
      const r = exportCopy({ dest, wordsFile });
      out(`${r.dest} に書きました\n${r.version.trimEnd()}`);
      return 0;
    } catch (e) {
      err((e as Error).message);
      return 1;
    }
  }
  // in the app's Task, the backlog is read and written through the app: these three would go to GitHub's Project and
  // labels directly, so they stop before any gh call (--dry-run too: GitHub is not the backlog read there)
  if ((command === "reconcile-project" || command === "bootstrap" || command === "sync-labels") && env.BACKLOG_URL) {
    err(IN_TASK_REFUSED(command));
    return 1;
  }
  // in the app's Task, gh-guard refuses `gh issue create`: the request is stored in the app like backlog create, and the
  // line callers read (要望を作成: #N, scripts/file-request.ts) is kept when the app numbers it at once (a backlog kept
  // in the app only; one sent to GitHub has no number until then)
  if (command === "request" && env.BACKLOG_URL) {
    const [title, bodyFile, ...extra] = rest;
    if (!title || !bodyFile || extra.length) return usage(err, "request <title> <body-file>");
    try {
      checkRequestBody(loadConfig(configPath), bodyFile);
    } catch (e) {
      err((e as Error).message);
      return 1;
    }
    const created = (s: string) => {
      const m = /^#(\d+) を作りました/.exec(s);
      out(m ? `>> 要望を作成: #${m[1]}（アプリに保存）` : s);
    };
    return runBacklog(["create", "--title", title, "--body-file", bodyFile, "--label", "type:request", "--field", "Status=Backlog"], env, { out: created, err });
  }
  // in the app's Task, set / triage are stored in the app like backlog set / triage: written to GitHub here, the
  // next edit stored in the app starts from the value before it and is sent as a conflict
  if (command === "backlog" || ((command === "set" || command === "triage") && env.BACKLOG_URL)) {
    // the configuration only tells whether triage takes a phase; none is needed to read or edit
    let phase = false;
    try {
      phase = !!loadConfig(configPath).fields.phase;
    } catch {
      /* no ops.config.json: triage takes no phase */
    }
    // without BACKLOG_URL, the commands go to GitHub: the configured Project gives list / view their Status (none
    // configured: Status `-`) and set / triage / --field their fields (none: refused)
    const config = async () => resolveProject(loadConfig(configPath), gh, env);
    const project = async () => {
      try {
        return projectOf(await config(), env);
      } catch {
        return null;
      }
    };
    // the PBI's required sections, for an edit's check (none when the configuration cannot be read: null and Story Points only)
    const pbiSections = () => {
      try {
        return loadConfig(configPath).sections.pbi.map(sectionName);
      } catch {
        return [];
      }
    };
    return runBacklog(command === "backlog" ? rest : args, env, { out, err }, { phase, gh, project, config, pbiSections });
  }
  if (command === "drive") {
    if (rest[0] === "--help" || rest[0] === "-h") {
      out(DRIVE_USAGE);
      return 0;
    }
    return runDrive(rest, env, { out, err });
  }
  if (command === "pbi-confirm") {
    if (rest[0] === "--help" || rest[0] === "-h") {
      out(PBI_CONFIRM_USAGE);
      return 0;
    }
    return runPbiConfirm(rest, env, { out, err });
  }
  if (command === "job") {
    if (rest[0] === "--help" || rest[0] === "-h") {
      out(JOB_USAGE);
      return 0;
    }
    return runJob(rest, env, { out, err });
  }
  if (command === "task") {
    if (rest[0] === "--help" || rest[0] === "-h") {
      out(TASK_USAGE);
      return 0;
    }
    return runTask(rest, env, { out, err });
  }
  if (command === "pull-main") {
    if (rest.length) return usage(err, "pull-main", 2);
    return pullMain(process.cwd(), out, err);
  }
  if (command === "heavy") {
    const HEAVY_USAGE = "heavy [--memory-only] [--name <名前>] -- <コマンド…>";
    let name: string | undefined;
    let memoryOnly = false;
    let i = 0;
    for (;;) {
      if (rest[i] === "--memory-only" && !memoryOnly) {
        memoryOnly = true;
        i += 1;
      } else if (rest[i] === "--name" && name === undefined) {
        name = rest[i + 1];
        if (!name) return usage(err, HEAVY_USAGE, 2);
        i += 2;
      } else break;
    }
    const cmd = rest[i] === "--" ? rest.slice(i + 1) : rest.slice(i);
    if (!cmd.length) return usage(err, HEAVY_USAGE, 2);
    let interrupted: NodeJS.Signals | undefined;
    let code: number;
    try {
      code = await withHeavySlot(name ?? cmd.slice(0, 3).join(" "), async () => {
        let proc: ReturnType<typeof Bun.spawn>;
        try {
          proc = Bun.spawn(cmd, { stdio: ["inherit", "inherit", "inherit"] });
        } catch (e) {
          err(`${cmd[0]} を起動できません: ${(e as Error).message}`);
          return 127;
        }
        // a stopped wrapper passes the signal on and gives the slot back when the command has ended
        const forward = (signal: NodeJS.Signals) => {
          interrupted = signal;
          proc.kill(signal);
        };
        const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
        for (const s of signals) process.on(s, forward);
        try {
          return await proc.exited;
        } finally {
          for (const s of signals) process.off(s, forward);
        }
      }, { log: err, memoryOnly });
    } catch (e) {
      err((e as Error).message);
      return 2;
    }
    if (interrupted) {
      process.kill(process.pid, interrupted);
      await new Promise(() => {}); // the signal's default action ends this process
    }
    return code;
  }
  if (command === "review-note") {
    if (rest.length !== 1 || (rest[0] !== "rules" && !isReviewer(rest[0]))) return usage(err, "review-note <codex|claude|rules>", 2);
    out(rest[0] === "rules" ? REVIEW_RULES : REVIEWER_NOTE[rest[0] as Reviewer]);
    return 0;
  }
  if (command === "review-attack") {
    if (rest.length !== 1 || rest[0] !== "prompt") return usage(err, "review-attack prompt", 2);
    out(attackPrompt());
    return 0;
  }
  if (command === "review-exhaust") {
    const [sub, ...args] = rest;
    const file = args.at(-1);
    const places = args.slice(0, -1);
    if (sub !== "prompt" || places.length === 0 || !file || !places.every(isPlace)) return usage(err, "review-exhaust prompt <path:line>... <前の指摘のファイル>", 2);
    let earlier: string;
    try {
      earlier = readFileSync(file, "utf8");
    } catch (e) {
      err((e as Error).message);
      return 2;
    }
    out(exhaustPrompt(places, earlier));
    return 0;
  }
  if (command === "review-arbiter") {
    const [sub, ...args] = rest;
    if (sub === "prompt" && args.length === 1 && statSync(args[0]!, { throwIfNoEntry: false })?.isDirectory()) {
      out(arbiterPrompt(roundOutputs(args[0]!)));
      return 0;
    }
    if (sub === "prompt") return usage(err, "review-arbiter prompt <_review のフォルダ>", 2);
    if (sub !== "check" || args.length !== 1) return usage(err, "review-arbiter prompt <_review のフォルダ> | review-arbiter check <ファイル>", 2);
    let text: string;
    try {
      text = readFileSync(args[0]!, "utf8");
    } catch (e) {
      err((e as Error).message);
      return 2;
    }
    const r = checkRulings(text);
    if (r.unreadable.length) {
      for (const u of r.unreadable) err(`unreadable: ${u}`);
      return 2;
    }
    for (const l of [...r.reviewerSide, ...r.missing]) out(l);
    return r.reviewerSide.length || r.missing.length ? 1 : 0;
  }
  if (command === "review-compare") {
    const [sub, file, ...extra] = rest;
    if (sub === "prompt" && !file) {
      out(comparePrompt());
      return 0;
    }
    const leftoversUsage = "review-compare leftovers <ファイル> --source <経路> --out <ディレクトリ>";
    if (sub === "leftovers") {
      const sourceAt = extra.indexOf("--source");
      const outAt = extra.indexOf("--out");
      const source = sourceAt < 0 ? undefined : extra[sourceAt + 1];
      const outDir = outAt < 0 ? undefined : extra[outAt + 1];
      if (!file || !source || !outDir || extra.length !== 4) return usage(err, leftoversUsage, 2);
      let text: string;
      try {
        text = readFileSync(file, "utf8");
      } catch (e) {
        err((e as Error).message);
        return 2;
      }
      const parsed = parseCompared(text);
      if (parsed.bad.length) {
        for (const b of parsed.bad) err(`unreadable: ${b}`);
        return 2;
      }
      const now = new Date();
      const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
      const requests = leftoverRequests(parsed.rows, source, today);
      if (!requests.length) return 0;
      // a body left from an earlier run would be read as this run's
      if (existsSync(outDir) && (!statSync(outDir).isDirectory() || readdirSync(outDir).length)) {
        err(`${outDir} is not an empty directory: write into a new directory`);
        return 2;
      }
      mkdirSync(outDir, { recursive: true });
      requests.forEach((r, i) => writeFileSync(join(outDir, `${i + 1}.md`), r.body));
      writeFileSync(join(outDir, "titles.tsv"), requests.map((r, i) => `${i + 1}\t${r.title}`).join("\n") + "\n");
      return 0;
    }
    if (sub !== "check" || !file || extra.length) return usage(err, `review-compare prompt | review-compare check <ファイル> | ${leftoversUsage}`, 2);
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (e) {
      err((e as Error).message);
      return 2;
    }
    const r = checkCompared(text);
    for (const l of r.lines) (r.code === 2 ? err : out)(l);
    return r.code;
  }
  if (command === "review-handled") {
    const kindAt = rest.indexOf("--kind");
    const kind = kindAt < 0 ? "review" : rest[kindAt + 1];
    const [pr, ...extra] = kindAt < 0 ? rest : rest.filter((_, i) => i !== kindAt && i !== kindAt + 1);
    if (!/^[1-9]\d*$/.test(pr ?? "") || extra.length || (kind !== "review" && kind !== "recheck")) return usage(err, "review-handled <PR> [--kind review|recheck]", 2);
    try {
      const pages = JSON.parse(await gh.run(["api", "--paginate", "--slurp", `repos/{owner}/{repo}/pulls/${pr}/comments`])) as InlineComment[][];
      const view = JSON.parse(await gh.run(["pr", "view", pr!, "--json", "comments"])) as { comments: Array<{ body: string }> };
      const text = handledFindings(pages.flat(), view.comments.map((c) => c.body), kind);
      if (text) out(text);
      return 0;
    } catch (e) {
      err((e as Error).message);
      return 1;
    }
  }
  if (command === "old-paths") {
    const [sub, base, ...tail] = rest;
    if ((sub !== "list" && sub !== "check") || !base || base.startsWith("-") || !tail.length || (sub === "check" && tail.length !== 1)) return usage(err, "old-paths list <base> <語>... | old-paths check <base> <PR 本文のファイル>", 2);
    const git = (args: string[], okCodes = [0]) => {
      const p = Bun.spawnSync(["git", ...args], { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" });
      if (!okCodes.includes(p.exitCode)) throw new Error(`git ${args[0]}: ${p.stderr.toString().trim() || `exit ${p.exitCode}`}`);
      return p.stdout.toString();
    };
    try {
      const added = addedLines(git(["diff", "-U0", "--no-color", "--no-ext-diff", `${base}...HEAD`]));
      // git grep exits 1 when nothing matches
      const hitsFor = (words: string[]): Hit[] => oldPathHits(git(["grep", "-n", "-I", "-F", "--no-color", ...words.flatMap((w) => ["-e", w])], [0, 1]), added);
      if (sub === "list") {
        out(oldPathsItem(tail, hitsFor(tail)));
        return 0;
      }
      const report = oldPathsReport(readFileSync(tail[0]!, "utf8"), hitsFor);
      if (report.text) out(report.text);
      return report.ok ? 0 : 1;
    } catch (e) {
      err((e as Error).message);
      return 2;
    }
  }
  if (command === "review-prep") {
    const outAt = rest.indexOf("--out");
    const dir = outAt < 0 ? undefined : rest[outAt + 1];
    const [pr, ...extra] = rest.filter((_, i) => i !== outAt && i !== outAt + 1);
    if (!/^[1-9]\d*$/.test(pr ?? "") || extra.length || !dir || dir.startsWith("--")) return usage(err, "review-prep <PR> --out <dir>", 2);
    const sh = async (cwd: string, cmd: string[]) => {
      const p = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe", env });
      const [o, e, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      return { code, out: o, err: e };
    };
    const io: PrepIo = {
      gh: async (a) => {
        const r = await sh(process.cwd(), ["gh", ...a]);
        if (r.code !== 0) throw new Error(`gh ${a.slice(0, 2).join(" ")}: ${r.err.trim().split("\n").at(-1) || `exit ${r.code}`}`);
        return r.out;
      },
      git: (cwd, a, ok = [0]) => {
        const p = Bun.spawnSync(["git", ...a], { cwd, stdout: "pipe", stderr: "pipe" });
        if (!ok.includes(p.exitCode)) throw new Error(`git ${a[0]}: ${p.stderr.toString().trim() || `exit ${p.exitCode}`}`);
        return p.stdout.toString();
      },
      run: sh,
      view: async (n) => {
        const r = await sh(process.cwd(), [process.execPath, join(import.meta.dir, "cli.ts"), "backlog", "view", String(n), "--fresh"]);
        if (r.code !== 0) throw new Error(`backlog view ${n}: ${r.err.trim().split("\n").at(-1) || `exit ${r.code}`}`);
        return r.out;
      },
    };
    try {
      const skillText = readFileSync(join(import.meta.dir, "../skills/cross-runner-review/SKILL.md"), "utf8");
      const r = await repoOf(gh, env);
      await prepareReview(io, { pr: Number(pr), out: dir, repo: `${r.owner}/${r.name}`, skillText, gate: gateScriptOf(), install: reviewInstallOf(process.cwd(), env.OPS_KIT_CONFIG) });
      out(resolve(dir, "_review"));
      return 0;
    } catch (e) {
      err(`review-prep: ${(e as Error).message}`);
      return 1;
    }
  }
  if (command === "idle-run") {
    const IDLE_USAGE = "idle-run --idle <秒> [--] <コマンド…>";
    const [flag, seconds, ...tail] = rest;
    const cmd = tail[0] === "--" ? tail.slice(1) : tail;
    const idleSeconds = Number(seconds);
    if (flag !== "--idle" || !/^[1-9]\d*$/.test(seconds ?? "") || idleSeconds > IDLE_SECONDS_MAX || !cmd.length) return usage(err, IDLE_USAGE, 2);
    try {
      const r = await runIdle(cmd, { idleSeconds, stdin: "inherit", onData: (chunk, stream) => process[stream].write(chunk) });
      if (r.idleKilled) err(IDLE_KILLED_LINE(idleSeconds));
      return r.code;
    } catch (e) {
      err(`${cmd[0]} を起動できません: ${(e as Error).message}`);
      return 127;
    }
  }
  if (command === "wait") {
    const o = parseWaitArgs(rest);
    if (!o) return usage(err, WAIT_USAGE, 2);
    try {
      return (await runWait(o)).code;
    } catch (e) {
      err(`${o.check[0]} を起動できません: ${(e as Error).message}`);
      return 127;
    }
  }
  // the kit's own commands (backlog, request) run in process; what they print is kept for the caller
  const kit = async (argv: string[]) => {
    const lines: string[] = [];
    const code = await main([...(configPath ? ["--config", configPath] : []), ...argv], gh, (s) => lines.push(s), err, sleep, env, glab);
    return { code, out: lines.join("\n") };
  };
  if (command === "deps-check") {
    if (rest[0] === "--help" || rest[0] === "-h") {
      out(DEPS_CHECK_USAGE);
      return 0;
    }
    if (rest.some((a) => a !== "--file-request") || rest.length > 1) return usage(err, "deps-check [--file-request]", 2);
    let extraConditions: string[] = [];
    try {
      extraConditions = loadConfig(configPath).depsCheck?.extraConditions ?? [];
    } catch (e) {
      // no ops.config.json is fine for a check that only reads; one that is there and does not read is not
      if (configPath || hasConfig() || rest.length) {
        err((e as Error).message);
        return 2;
      }
    }
    return depsCheck({ fileRequest: rest.length === 1, extraConditions }, realDepsCheckDeps(gh, env, kit, { out, err }));
  }
  if (command === "public-sync") {
    const flags = new Set(["--dry-run", "--adopted", "--adopt-baseline", "--major", "--check"]);
    const valued = new Set(["--source", "--target-url"]);
    const given: Record<string, string> = {};
    const on = new Set<string>();
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (flags.has(a)) on.add(a);
      else if (valued.has(a) && rest[i + 1] !== undefined && !rest[i + 1]!.startsWith("--")) given[a] = rest[++i]!;
      else return usage(err, "public-sync [--source <ref>] [--dry-run] [--adopted] [--adopt-baseline] [--major] [--target-url <url>] | public-sync --check [--source <ref>]", 2);
    }
    if (on.has("--check") && (on.size > 1 || given["--target-url"])) return usage(err, "public-sync --check [--source <ref>]", 2);
    const adoptUsage = "public-sync --adopt-baseline --source <vX.Y.Z> [--dry-run] [--target-url <url>] (publicSync.versioning: independent)";
    if (on.has("--adopt-baseline") && !given["--source"]) return usage(err, adoptUsage, 2);
    if (on.has("--major") && on.has("--adopt-baseline")) return usage(err, "public-sync --major cannot be combined with --adopt-baseline (the migration is fixed at v0.1.0)", 2);
    if (on.has("--check")) {
      try {
        const cfg = loadPublicSync(configPath, undefined, given["--source"] ?? "HEAD");
        const repo = checkedRepo(env);
        // the public copy's own CI: its origin is publicSync.target, and there is no private name to look for
        if (publicCopyRefusal(repo)) {
          out(`public check: skipped (${repo} is publicSync.target, the public copy)`);
          return 0;
        }
        out(check({ host: hostAws(), privateRepo: repo, target: cfg.target, include: cfg.include, exclude: cfg.exclude, allowRefs: cfg.allowRefs, rewrite: cfg.rewrite, source: given["--source"] }, spawnRun));
        return 0;
      } catch (e) {
        err((e as Error).message);
        return 1;
      }
    }
    let privateRepo = "";
    try {
      // the migration sends no tree: it reads the current setting (origin/main), as the --source tag predates versioning
      const cfg = loadPublicSync(configPath, undefined, on.has("--adopt-baseline") ? "origin/main" : (given["--source"] ?? "origin/main"));
      if (on.has("--adopt-baseline") && cfg.versioning !== "independent") return usage(err, adoptUsage, 2);
      if (on.has("--major") && cfg.versioning !== "independent") return usage(err, "public-sync --major needs publicSync.versioning: independent (otherwise the version is the --source tag's name)", 2);
      const r = await repoOf(gh);
      privateRepo = `${r.owner}/${r.name}`;
      out(sync({ host: hostAws(), privateRepo, target: cfg.target, versioning: cfg.versioning, prerelease: cfg.prerelease, include: cfg.include, exclude: cfg.exclude, allowRefs: cfg.allowRefs, rewrite: cfg.rewrite, serviceUsers: cfg.serviceUsers, source: given["--source"], targetUrl: given["--target-url"], dryRun: on.has("--dry-run"), adopted: on.has("--adopted"), adoptBaseline: on.has("--adopt-baseline"), major: on.has("--major") }, spawnRun));
      return 0;
    } catch (e) {
      const message = (e as Error).message;
      // a --source tag stopped by the tree check: whether origin/main, by its own publicSync, has the hits fixed
      const main = () => ({ ...loadPublicSync(configPath, undefined, "origin/main"), privateRepo });
      err(given["--source"] && privateRepo ? withStaleNote(message, main, spawnRun) : message);
      return 1;
    }
  }
  if (command === "sync-labels") {
    const dryRun = rest.includes("--dry-run");
    const files = rest.filter((a) => a !== "--dry-run");
    if (files.length > 1 || files[0]?.startsWith("--")) return usage(err, "sync-labels [<file>] [--dry-run]", 2);
    try {
      const want = parseLabels(readFileSync(files[0] ?? ".github/labels.yml", "utf8"));
      const r = await repoOf(gh);
      await syncLabels(gh, `${r.owner}/${r.name}`, want, { dryRun }, out);
      return 0;
    } catch (e) {
      err((e as Error).message);
      return 1;
    }
  }
  if (command === "mr") return mr(rest, glab, out, err);
  if (command === "pr") {
    const [sub, ...ids] = rest;
    if (sub === "push-rebased") {
      if (ids.length) return usage(err, "pr push-rebased（引数は取りません）", 2);
      const r = pushRebased(gitIn(process.cwd()));
      (r.ok ? out : err)(r.message);
      return r.ok ? 0 : 1;
    }
    if (sub === "post-review") {
      const POST = "pr post-review <PR> --who <runner> --file <path> [--mark review|attack] [--note <text>] [--job <id>]";
      const [pr, ...flags] = ids;
      const given: Record<string, string> = {};
      for (let i = 0; i < flags.length; i += 2) {
        const v = flags[i + 1];
        if (!["--who", "--file", "--mark", "--note", "--job"].includes(flags[i]!) || v === undefined || (v.startsWith("--") && flags[i] !== "--note") || flags[i]! in given) return usage(err, POST, 2);
        given[flags[i]!] = v;
      }
      const mark = given["--mark"] ?? "review";
      if (!/^[1-9]\d*$/.test(pr ?? "") || !given["--who"] || !given["--file"] || (mark !== "review" && mark !== "attack")) return usage(err, POST, 2);
      try {
        let model = NO_JOB_MODEL;
        if (given["--job"]) {
          let listed = "";
          const code = await runJob(["list", "--json"], env, { out: (s) => (listed += s), err: () => {} });
          model = modelLine(code === 0 ? listed : "", given["--job"]);
        }
        const r = await postReview(gh, { pr: pr!, who: given["--who"], file: given["--file"], mark, note: given["--note"] ?? "", model });
        out(`PR #${pr}: レビュー ${r.inline} 件の指摘、要約に差分外の指摘 ${r.outside} 件${r.refused ? "（レビューは GitHub が断ったので全部を要約に回した）" : ""}`);
        return 0;
      } catch (e) {
        err((e as Error).message);
        return 1;
      }
    }
    if (sub === "reply-threads") {
      const REPLY = "pr reply-threads <PR> --file <path>";
      const [pr, ...flags] = ids;
      if (!/^[1-9]\d*$/.test(pr ?? "") || flags.length !== 2 || flags[0] !== "--file" || !flags[1] || flags[1].startsWith("--")) return usage(err, REPLY, 2);
      let rows;
      try {
        rows = readReplyFile(flags[1]);
      } catch (e) {
        return usage(err, `${REPLY}\n${(e as Error).message}`, 2);
      }
      try {
        const r = await repoOf(gh);
        const done = await replyThreads(gh, r.owner, r.name, pr!, rows);
        out(`PR #${pr}: 返信 ${done.replied} 件、resolve ${done.resolved} 件`);
        for (const f of done.failed) err(f);
        return done.failed.length ? 1 : 0;
      } catch (e) {
        err((e as Error).message);
        return 1;
      }
    }
    if (sub !== "resolve-thread" || ids.length === 0) return usage(err, "pr resolve-thread <thread id>... | pr reply-threads ... | pr post-review ... | pr push-rebased");
    const bad = ids.filter((id) => !/^PRRT_[\w-]+$/.test(id));
    if (bad.length) return usage(err, `レビュースレッドの id ではありません（PRRT_ で始まるもの）: ${bad.join(" ")}`);
    let failed = 0;
    for (const id of ids) {
      try {
        await resolveReviewThread(gh, id);
        out(`${id} resolved`);
      } catch (e) {
        err(`${id}: ${(e as Error).message}`);
        failed++;
      }
    }
    return failed ? 1 : 0;
  }
  if (command === "issue-refs") {
    if (rest[0] === "--help" || rest[0] === "-h") {
      out(ISSUE_REFS_USAGE);
      return 0;
    }
    if (rest.some((a) => a.startsWith("-"))) return usage(err, "issue-refs [<path>...]", 2);
    try {
      const top = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"], { stdout: "pipe", stderr: "pipe" });
      if (top.exitCode !== 0) throw new Error(`git rev-parse: ${top.stderr.toString().trim()}`);
      const cwd = top.stdout.toString().trim();
      // a path is read from the current directory, as the repository's top-relative path git lists; `.` at the top names every file
      const named = rest.map((a) => relative(cwd, resolve(a)));
      const outside = named.find((a) => a === ".." || a.startsWith("../") || isAbsolute(a));
      if (outside !== undefined) throw new Error(`outside the repository: ${outside}`);
      const cfg = named.length ? undefined : loadPublicSync(configPath);
      const files = named.length
        ? publicFiles(named.includes("") ? undefined : named.map((a) => (statSync(join(cwd, a), { throwIfNoEntry: false })?.isDirectory() ? `${a}/` : a)), [], cwd)
        : publicFiles(cfg!.include, cfg!.exclude, cwd);
      let hits = 0;
      for (const f of files) {
        for (const r of findIssueRefs(f, readFileSync(join(cwd, f), "utf8"))) {
          out(`${f}:${r.line}: ${r.text.trim()}`);
          hits++;
        }
      }
      out(`hits: ${hits} / files: ${files.length}`);
      return hits > 0 ? 1 : 0;
    } catch (e) {
      err(`issue-refs: ${(e as Error).message}`);
      return 2;
    }
  }
  if (command === "outline") {
    if (rest[0] === "--help" || rest[0] === "-h") {
      out(OUTLINE_USAGE);
      return 0;
    }
    if (rest[0] === "build") return runOutlineBuild(rest.slice(1), { out, err });
    if (rest[0] === "render" && rest.includes("--state")) return runOutlineRedraw(rest.slice(1), { out, err });
    if (rest[0] === "compare") return runOutlineCompare(rest.slice(1), { out, err });
    if (rest[0] === "file-dups") return runFileDups(rest.slice(1), { out, err }, kit);
    return runOutline(rest, { out, err });
  }
  if (command === "file-size") {
    if (rest[0] === "--help" || rest[0] === "-h") {
      out(FILE_SIZE_USAGE);
      return 0;
    }
    if (rest.length) return usage(err, "file-size", 2);
    try {
      const found = fileSizeOf(undefined, configPath);
      if (!found) {
        out("file-size: skipped (no fileSize in the settings)");
        return 0;
      }
      const r = runFileSize(found.root, found.fileSize, { fromCheckout: found.fromCheckout, env });
      for (const l of r.lines) out(l);
      return r.code;
    } catch (e) {
      err(`file-size: ${(e as Error).message}`);
      return 2;
    }
  }
  if (command === "word-check") {
    if (rest[0] === "--help" || rest[0] === "-h") {
      out(WORD_CHECK_USAGE);
      return 0;
    }
    const source = rest.indexOf("--source");
    const worktree = rest.includes("--worktree");
    const known = rest.filter((a, i) => a !== "--worktree" && !(a === "--source" || (source >= 0 && i === source + 1)));
    if (known.length || (source >= 0 && (!rest[source + 1] || rest[source + 1]!.startsWith("-") || worktree || rest.lastIndexOf("--source") !== source))) return usage(err, "word-check [--source <ref> | --worktree]", 2);
    try {
      const found = wordCheckOf(undefined, configPath);
      if (!found) {
        out("word-check: skipped (no wordCheck in the settings)");
        return 0;
      }
      const r = wordCheck({ wordsFile: join(found.root, found.wordCheck.wordsFile), root: found.root, baseline: found.wordCheck.baseline, source: source >= 0 ? rest[source + 1] : undefined, worktree, tree: (at) => { const cfg = loadPublicSync(configPath, undefined, at); return { target: cfg.target, include: cfg.include, exclude: cfg.exclude, rewrite: cfg.rewrite }; }, privateRepo: () => checkedRepo(env) }, spawnRun);
      for (const l of r.lines) out(l);
      return r.code;
    } catch (e) {
      err(`word-check: ${(e as Error).message}`);
      return 2;
    }
  }
  if (command === "hotspots") {
    if (rest[0] === "--help" || rest[0] === "-h") {
      out(HOTSPOTS_USAGE);
      return 0;
    }
    let days = 30;
    let top = 20;
    let json: string | undefined;
    let workspace: string | undefined;
    for (let i = 0; i < rest.length; i++) {
      const v = rest[i + 1];
      if (rest[i] === "--days" && /^[1-9]\d*$/.test(v ?? "")) days = Number(rest[++i]);
      else if (rest[i] === "--top" && /^[1-9]\d*$/.test(v ?? "")) top = Number(rest[++i]);
      else if (rest[i] === "--json" && v !== undefined && !v.startsWith("--")) json = rest[++i];
      else if (rest[i] === "--workspace" && v !== undefined && !v.startsWith("--")) workspace = rest[++i];
      else return usage(err, "hotspots [--days <n>] [--top <n>] [--workspace <id>] [--json <file>]", 2);
    }
    try {
      const toplevel = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"], { stdout: "pipe", stderr: "pipe" });
      if (toplevel.exitCode !== 0) throw new Error(`git rev-parse: ${toplevel.stderr.toString().trim()}`);
      const root = toplevel.stdout.toString().trim();
      const rows = gitHotspots(root, { days });
      const shared = sharedFilesOf(root, configPath && resolve(configPath));
      const marked = sharedMarks(rows, shared);
      const now = Date.now();
      const named = await storedNamed(env, { root, workspace, since: now - days * 86_400_000, now });
      const shown = { top, candidates: sharedCandidates(rows, shared, top), days, named };
      out(formatHotspots(marked, shown));
      if (json) writeFileSync(json, JSON.stringify(hotspotsJson(marked, shown), null, 2) + "\n");
      return 0;
    } catch (e) {
      err(`hotspots: ${(e as Error).message}`);
      return 2;
    }
  }
  // The two checks read no configuration: they run in any directory, with or without an ops.config.json
  if (command === "scan-text" || command === "scan-issues") {
    try {
      if (command === "scan-text") {
        if (rest[0] === "--help" || rest[0] === "-h") {
          out(SCAN_TEXT_USAGE);
          return 0;
        }
        const [file, ...extra] = rest;
        if (!file || extra.length) return usage(err, "scan-text <file|->", 2);
        const hits = findSecrets(file === "-" ? await Bun.stdin.text() : readFileSync(file, "utf8"), hostAws());
        for (const h of hits) out(`${file}:${h.line}: ${h.kind}`);
        return hits.length > 0 ? 1 : 0;
      }
      const SCAN_USAGE = "scan-issues [<owner/name>] [--since <ISO 8601>] [--recheck <URL>]...";
      const positional: string[] = [];
      const recheck: string[] = [];
      let since: string | undefined;
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i]!;
        if (a === "--since" || a === "--recheck") {
          const v = rest[++i];
          if (v === undefined) return usage(err, SCAN_USAGE, 2);
          if (a === "--since") since = v;
          else recheck.push(v);
        } else positional.push(a);
      }
      const [named, ...extra] = positional;
      if (extra.length || (named !== undefined && !/^[^/\s]+\/[^/\s]+$/.test(named))) return usage(err, SCAN_USAGE, 2);
      if (since !== undefined && Number.isNaN(Date.parse(since))) return usage(err, SCAN_USAGE, 2);
      let repo = named;
      if (repo === undefined) {
        const r = await repoOf(gh);
        repo = `${r.owner}/${r.name}`;
      }
      const mine = `https://github.com/${repo}/`.toLowerCase(); // names on GitHub do not tell case
      if (recheck.some((u) => !u.toLowerCase().startsWith(mine))) return usage(err, SCAN_USAGE, 2);
      const { hits, scanned } = await scanIssues(gh, repo, sleep, hostAws(), { since, recheck });
      for (const h of hits) out(`${h.url}: ${h.kind}（${h.line} 行目）`);
      out(`hits: ${hits.length} / scanned: ${scanned}`);
      return hits.length > 0 ? 1 : 0;
    } catch (e) {
      err((e as Error).message);
      return 2;
    }
  }
  let cfg: OpsConfig;
  try {
    cfg = loadConfig(configPath);
  } catch (e) {
    // a workspace kept in the app without GitHub is linted with the kit's template when it has no file of its own
    if (command === "lint" && !configPath && env.BACKLOG_URL && env.BACKLOG_WORKSPACE && !env.GH_REPO && !hasConfig()) {
      err("ops.config.json が無いので既定の選択肢（ops-kit/template/ops.config.json）で検査");
      cfg = defaultConfig();
    } else {
      err((e as Error).message);
      return command === "lint" ? 2 : 1;
    }
  }
  try {
    const stored = command === "lint" && !!env.BACKLOG_URL;
    if (["set", "triage", "reconcile-project", "bootstrap", "request"].includes(command) || (command === "lint" && !stored && !rest.includes("--no-project"))) cfg = await resolveProject(cfg, gh);
    switch (command) {
      case "set": {
        const [issue, field, value] = rest;
        if (!issue || !field || value === undefined || rest.length !== 3) return usage(err, "set <issue> <field> <value>");
        await setField(gh, cfg, issueNumber(issue), field, value, out);
        return 0;
      }
      case "triage": {
        const { ref: issue, priority, phase, parent, status, extra } = parseTriageArgs(rest, !!cfg.fields.phase);
        if (!issue || !priority || extra.length) {
          return usage(err, triageUsage(!!cfg.fields.phase));
        }
        await triage(gh, cfg, issueNumber(issue), { priority, phase, parent: parent ? issueNumber(parent) : undefined, status: status || undefined }, out);
        return 0;
      }
      case "reconcile-project": {
        if (rest.some((a) => a !== "--dry-run")) return usage(err, "reconcile-project [--dry-run]");
        await reconcileProject(gh, cfg, { dryRun: rest.includes("--dry-run") }, out);
        return 0;
      }
      case "lint": {
        const lintUsage = "lint [--no-project] [--fresh] [--issue <PBI>]";
        const issueAt = rest.indexOf("--issue");
        const scopeArg = issueAt < 0 ? undefined : rest[issueAt + 1];
        const flags = issueAt < 0 ? rest : rest.filter((_, i) => i !== issueAt && i !== issueAt + 1);
        if (flags.some((a) => a !== "--no-project" && a !== "--fresh") || new Set(flags).size !== flags.length || (issueAt >= 0 && (scopeArg === undefined || !/^[1-9][0-9]*$/.test(scopeArg)))) return usage(err, lintUsage, 2);
        const scope = scopeArg === undefined ? undefined : Number(scopeArg);
        const records = stored ? await readRecords(env, { fresh: rest.includes("--fresh") }) : undefined;
        if (records) err(`アプリの保存値を検査（${records.repository}、最終取得 ${new Date(records.fetchedAt).toISOString()}${rest.includes("--fresh") && !records.unsynced ? "、取込み済み" : ""}）`);
        if (records?.unsynced) err(records.unsynced);
        // the registry sits next to ops.config.json; a repository without one is not checked for it. Its numbers are this
        // checkout's Issues, so it is read only when the linted repository is this checkout's own (not GH_REPO / --workspace elsewhere)
        const dir = configPath || hasConfig() ? dirname(findConfig(configPath)) : null;
        const remote = dir && existsSync(join(dir, KNOWN_FAILURES_FILE)) ? originOf(dir) : null;
        const own = remote ? remoteOf(remote)?.path ?? null : null;
        const target = !dir ? null : records?.repository ?? (await repoName(env, dir).catch(() => null));
        const registry = dir && own && target && own.toLowerCase() === target.toLowerCase() ? join(dir, KNOWN_FAILURES_FILE) : null;
        if (dir && !registry && existsSync(join(dir, KNOWN_FAILURES_FILE))) err(`${KNOWN_FAILURES_FILE} は検査しない（検査する ${target ?? "リポジトリ不明"} がこの checkout の origin ${own ?? "不明"} と違う）`);
        const knownFailures = registry && existsSync(registry) ? parseKnownFailures(readFileSync(registry, "utf8")) : undefined;
        const { violations, warnings } = await lint(gh, cfg, { withProject: !rest.includes("--no-project"), records, knownFailures, scope });
        for (const line of formatLint(violations, warnings, scope)) out(line);
        return violations.length > 0 ? 1 : 0;
      }
      case "bootstrap": {
        const dryRun = rest.includes("--dry-run");
        const words = rest.filter((a) => a !== "--dry-run");
        if (words.length !== 1 || !words[0]) return usage(err, "bootstrap <title> [--dry-run]");
        await bootstrap(gh, cfg, { title: words[0], dryRun }, out);
        return 0;
      }
      case "request": {
        const [title, bodyFile, ...extra] = rest;
        if (!title || !bodyFile || extra.length) return usage(err, "request <title> <body-file>");
        await createRequest(gh, cfg, { title, bodyFile }, out);
        return 0;
      }
      default:
        return usage(err, `知らないコマンドです: ${command}`);
    }
  } catch (e) {
    err((e as Error).message);
    // lint: anything but a finished check is "could not check", never a pass or a violation count
    return command === "lint" ? 2 : 1;
  }
}

function hasConfig(): boolean {
  try {
    findConfig(undefined);
    return true;
  } catch {
    return false;
  }
}

function issueNumber(s: string): number {
  if (!/^#?[0-9]+$/.test(s)) throw new UsageError(`Issue 番号ではありません: ${s}`);
  return Number(s.replace(/^#/, ""));
}

/** `mr …`: GitLab's MR and discussions through glab, on the checkout's GitLab project. */
async function mr(rest: string[], glab: Sh, out: (s: string) => void, err: (s: string) => void): Promise<number> {
  const [sub, ...args] = rest;
  const flag = (name: string) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args.splice(i, 2)[1] : undefined;
  };
  const text = (f: string | undefined) => (f === "-" ? Bun.stdin.text() : f ? Bun.file(f).text() : Promise.resolve(undefined));
  const usageMr = (m: string) => usage(err, m, 2);
  let target;
  try {
    target = forgeTargetOf(process.cwd(), originOf(process.cwd()));
  } catch (e) {
    return usageMr((e as Error).message);
  }
  if (target.service !== "gitlab") return usageMr(`このリポジトリは ${target.service} です。PR は gh を使ってください`);
  try {
    if (sub === "create") {
      const [source, into, title, body] = [flag("source"), flag("target"), flag("title"), await text(flag("body-file"))];
      if (!source || !into || !title || body === undefined || args.length) return usageMr("mr create --source <branch> --target <branch> --title <t> --body-file <f|->");
      const m = await createGitlabMr(glab, target, { source, target: into, title, description: body }, hostAws());
      out(`!${m.iid} ${m.url}`);
      return 0;
    }
    const iid = Number(args.shift());
    if (!Number.isInteger(iid) || iid <= 0) return usageMr(`mr ${sub ?? "<create|view|discussions|note|resolve>"} <iid> …`);
    if (sub === "view" && !args.length) return out(JSON.stringify(await viewGitlabMr(glab, target, iid), null, 2)), 0;
    if (sub === "discussions" && !args.length) return out(JSON.stringify(await gitlabMrDiscussions(glab, target, iid), null, 2)), 0;
    if (sub === "note") {
      const [body, path, line] = [await text(flag("body-file")), flag("path"), flag("line")];
      if (body === undefined || args.length || (path === undefined) !== (line === undefined) || (line !== undefined && !/^[1-9]\d*$/.test(line))) return usageMr("mr note <iid> --body-file <f|-> [--path <file> --line <n>]");
      out(await startGitlabDiscussion(glab, target, iid, body, path ? { path, line: Number(line) } : undefined, hostAws()));
      return 0;
    }
    if (sub === "resolve" && args.length) {
      let failed = 0;
      for (const id of args) {
        try {
          await resolveGitlabDiscussion(glab, target, iid, id);
          out(`${id} resolved`);
        } catch (e) {
          err(`${id}: ${(e as Error).message}`);
          failed++;
        }
      }
      return failed ? 1 : 0;
    }
    return usageMr("mr <create|view|discussions|note|resolve> …");
  } catch (e) {
    err((e as Error).message);
    return 1;
  }
}

function usage(err: (s: string) => void, msg: string, code = 1): number {
  err(`${msg}\n（bun ops-kit/src/cli.ts --help で使い方）`);
  return code;
}

if (import.meta.main) {
  const code = await main(process.argv.slice(2));
  await Promise.all(posting);
  process.exit(code);
}
