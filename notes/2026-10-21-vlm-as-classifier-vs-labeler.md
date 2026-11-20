---
title: VLMを分類器の置き換えに使わない理由と使いどころ
date: 2026-10-21
topics: [ml, vision, vlm, clip, classification, labeling]
status: active
question: 大型 VLM（PaliGemma・Gemma 系）は CLIP＋線形ヘッドの分類器を置き換えられるか
sources:
  - https://arxiv.org/abs/2405.18415
  - https://huggingface.co/google/gemma-4-31B
---

## 結論

- VLM は CLIP を画像エンコーダに使っていても、ImageNet 等の標準的な画像分類で CLIP に大きく劣る（NeurIPS 2024）。主因はデータ（クラスに触れた回数）で、分類データを十分に学習させれば並ぶが、推論費用は CLIP＋線形ヘッドの桁違い。
- 使いどころは分類器の置き換えではなく、(1) 検索で引いた候補画像のラベラー (2) 難例の委譲先 (3) 曖昧画像の上位判定。ラベラーと委譲先を同系統にしない。
- モデル選定で見るのは、非英語の記述力・ライセンス・配備先（自前のクラウドプロジェクト内に置けるか）・画像トークン予算（低予算は分類向き、高予算は OCR 向き）。2026年時点では Gemma 4（Apache 2.0、140言語超、Vertex AI Model Garden から配備可）が PaliGemma 2（Gemma 2 世代、非英語が弱い）より適する。

## 根拠

- Why are Visually-Grounded Language Models Bad at Image Classification?（NeurIPS 2024）：VLM の分類性能は CLIP に劣り、原因は主に学習データ。分類データで学習させると差が縮む。
- Gemma 4 の画像トークン予算は 70・140・280・560・1120 から選べ、Google のモデルカードは低予算を分類・キャプション・動画向き、高予算を OCR・文書の読み取り向きとしている。ライセンスは Apache 2.0、140言語超で事前学習。
- Gemma 4 は Vertex AI Model Garden から自前のエンドポイントへ配備できる（Google の開発者フォーラムの手順記事、2026-04-02）。

## 適用条件

- VLM をラベラーに使うときは、既存のラベラー（別系統の LLM）と同一手順（画像あたり複数回、クラスごとに yes/maybe/no、定義文）で監査標本の一致率を測ってから使う。
- 対象画像を外部 API に送れるかは別途の確認事項。自前プロジェクト内に配備できるモデルなら、この確認が軽くなる。

## 未確認

- 日本語×画像のラベル精度、スループット、1枚あたり費用は未実測。

## 追記 2026-11-20

複数のタスクに対応した VLM（PaliGemma 型）に、分類の精度に効く使い方があるかを足す。結論は変えない。

- PaliGemma は、微調整して使う土台として作られている。指示に従う学習はしておらず、論文は事前学習の狙いを「そのまま使えるモデルではない」と書き、転移の評価はすべて全パラメータを微調整した結果。ゼロショットで聞く使い方が弱いのは設計どおり。微調整に要る量は、大半のタスクで4,000例あれば全データを使ったときの点の10%以内、256例で20%以内（少数例では seed によるぶれが大きいタスクがある）。画像エンコーダは SigLIP-So400m。
- 分類のラベルで微調整した VLM と、同じ画像エンコーダに線形ヘッドを付けたものの差は −1.1〜+1.5 ポイント（NeurIPS 2024 の論文の表。ImageNet で LLaVA-1.5-7B 85.7・CLIP-L 85.2、BLIP-2 88.0・EVA-G 86.5）。LLM 側まで LoRA で学習した設定は、ImageNet で損失が跳ねて結果が出ていない。線形ヘッドの分類器がすでに同系統のエンコーダを使っていれば、微調整した VLM を足しても誤り方が似る可能性がある（未検証）。
- 複数のタスクを同時に学習させたことが分類に効いた報告は、見つかった範囲で1件。結核の胸部 X 線1,149枚で、PaliGemma を診断・報告文・質問応答・検出・領域分割の5タスクで同時に微調整すると、診断の正解率が90.32%、診断だけの微調整は85.48%（PaliGemma-CXR）。検出・領域の教師データがあることが前提で、評価は全体の約1割。
- 検出・領域の出力は、VLM・エージェントを推論時に動かす形ではなく、付けた箱で検出器を学習して推論時の切り出しに使う形と、学習時だけの補助の教師にする形で、上位解法に出てくる（位置が決め手になる課題。同日訂正：当初は「学習時の補助の教師として」だけと書いていた。1位の解法の原文で確認）。文字読み取りの結果は、文字がクラスを決める画像で効く。組み合わせ方ごとの事例と数値は 2026-11-20「VLM・LLMを識別モデルに組み合わせて精度が上がった形と上がらなかった形」。
- PaliGemma の論文の転移先（説明文・質問応答・領域分割・動画など）に、単純な画像分類の結果は載っていない（同日、論文の全体を確認）。未確認：PaliGemma 型を画像分類に使った Kaggle の上位解法は見つかっていない。

## 出典

- Why are Visually-Grounded Language Models Bad at Image Classification?: https://arxiv.org/abs/2405.18415
- Gemma 4 のモデルカード（Google、Hugging Face）: https://huggingface.co/google/gemma-4-31B
- Gemma 4 の画像の扱い（Google 公式）: https://ai.google.dev/gemma/docs/capabilities/vision
- End-to-end guide: Fine-tuning and serving Gemma 4 on Vertex AI: https://discuss.google.dev/t/end-to-end-guide-fine-tuning-and-serving-gemma-4-on-vertex-ai/345865
- PaliGemma の論文（arXiv 2407.07726）: https://arxiv.org/html/2407.07726v2 ／ 要旨: https://arxiv.org/abs/2407.07726
- Why are Visually-Grounded Language Models Bad at Image Classification?（NeurIPS 2024 の論文）: https://proceedings.neurips.cc/paper_files/paper/2024/file/5c7024041be305c94d7311cfcc53d93e-Paper-Conference.pdf
- PaliGemma-CXR: A Multi-task Multimodal Model for TB Chest X-ray Interpretation: https://arxiv.org/html/2503.00171v1
