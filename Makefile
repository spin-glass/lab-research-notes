.PHONY: index check inbox

index:
	python3 scripts/build_index.py

check:
	python3 scripts/build_index.py --check

# 受信箱の未処理フィードバックのうち、ノート宛てのものを表示するだけ（取り込み手順は CLAUDE.md）。
# ノート以外の送り先（ラベル tool-docs、改名前の tool-slides など）は、それぞれのリポジトリで取り込む
inbox:
	gh issue list -R spin-glass/tool-notes-inbox -l feedback -s open --search "-label:tool-docs -label:tool-slides"
