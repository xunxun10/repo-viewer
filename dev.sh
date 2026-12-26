#!/bin/bash

S_DIR=$(dirname $(readlink -m $0))
PKG="$S_DIR/package.json"

function Info(){
    echo -e "\033[32m`date '+%Y-%m-%d %H:%M:%S'` Info: $1\033[0m";
}

function Error(){
    echo -e "\033[31m`date '+%Y-%m-%d %H:%M:%S'` Error: $1\033[0m";
}

function CheckOption(){
    if [ $? -ne 0 ]; then
        Error "$1";
        exit 1;
    fi
}

function _elapsed() {
    local t_start=$1
    local elapsed=$(($(date +%s) - t_start))
    Info "耗时: ${elapsed}s"
}

function run(){
    Info "启动 Electron 开发模式..."
    cd "$S_DIR" && npm start
}

function show_help() {
    echo "Usage: ./dev.sh <command> [options]"
    echo ""
    echo "Commands:"
    echo "  run       启动 Electron 开发模式（npm start）"
    echo "  new       小版本 +1（如 0.5.2 -> 0.5.3），末位递增"
    echo "  new major 大版本 +1（如 0.5.2 -> 0.6.0），中间位递增、末位归零"
    echo "  chg       将尚未记录的 git 提交追加到 change_log.txt（记录上次执行时间，人工调整后不会重复追加）"
    echo "  build     运行 npm run dist 构建"
    echo "  pack      构建并打包为完整安装包（含 tar.gz / zip）"
    echo "  incr      生成增量更新包（基于 dist.files.md5 对比）"
    echo "  incr label  仅生成 dist.files.md5 标签文件"
    echo "  clean     清理 dist 目录下的构建产物"
    echo "  push      将本地多个 commit squash 后推送到远程"
    echo "  release   读取 package.json 版本号，检查工作区、分支同步和 change_log 后创建并推送 tag，触发 GitHub Actions 自动发布 Release"
    echo "  help      显示此帮助信息"
}

function incr_version() {
    local t_start=$(date +%s)
    local ver=$(grep '"version"' "$PKG" | head -1 | awk -F '"' '{print $4}')
    if [ -z "$ver" ]; then
        Error "无法读取版本号"
        exit 1
    fi

    local major=$(echo "$ver" | cut -d. -f1)
    local minor=$(echo "$ver" | cut -d. -f2)
    local patch=$(echo "$ver" | cut -d. -f3)

    if [ "$1" == "major" ]; then
        local new_minor=$((minor + 1))
        local new_ver="$major.$new_minor.0"
        Info "升级大版本（中间位）"
    else
        local new_patch=$((patch + 1))
        local new_ver="$major.$minor.$new_patch"
        Info "升级小版本（末位）"
    fi

    sed -i "s/\"version\": \"$ver\"/\"version\": \"$new_ver\"/" "$PKG"
    Info "版本号: $ver -> $new_ver"

    # 同步更新 README 中的版本徽章（如 shields.io/badge/version-x.y.z）
    local readme="$S_DIR/README.md"
    if [ -f "$readme" ] && grep -qE 'shields\.io/badge/version-[0-9]+\.[0-9]+\.[0-9]+' "$readme"; then
        sed -i -E "s#(shields\.io/badge/version-)[0-9]+\.[0-9]+\.[0-9]+#\1${new_ver}#g" "$readme"
        Info "已更新 $readme 版本号"
    fi

    # 在 change_log.txt 末尾追加空行和新版本信息
    local changelog="$S_DIR/change_log.txt"
    if [ -s "$changelog" ] && [ -n "$(tail -c 1 "$changelog")" ]; then
        echo "" >> "$changelog"
    fi
    if [ -s "$changelog" ] && [ -n "$(tail -n 1 "$changelog")" ]; then
        echo "" >> "$changelog"
    fi
    echo "$new_ver" >> "$changelog"
    Info "已更新 $changelog"
    _elapsed $t_start
}

function build(){
    local t_start=$(date +%s)
    local arch=$(_detect_arch)
    if [ "$arch" == "unknown" ]; then
        Error "不支持的平台";
        exit 1;
    fi
    if [ "$arch" == "arm64" ]; then
        Info "目标平台: linux-arm64，执行 npm run arm 构建 ..."
        mkdir -p "$S_DIR"/dist
        cd "$S_DIR" && npm run arm;
    else
        Info "目标平台: win32-x64，执行 npm run dist 构建 ..."
        mkdir -p "$S_DIR"/dist && cd "$S_DIR"/dist &&  rm -rf repo-viewer* repo-viewer-win32-x64*.tar.gz repo-viewer-win32-x64*.zip repo-viewer-win32-x64;
        cd "$S_DIR" && npm run dist;
    fi
    _elapsed $t_start "构建"
}

function _detect_arch() {
    case "$(uname -m)" in
        x86_64|amd64)            echo "x64" ;;
        aarch64|arm64|armv8*)    echo "arm64" ;;
        *)                       echo "unknown" ;;
    esac
}

function _detect_platform() {
    case "$(_detect_arch)" in
        x64)
        dist_dir="dist/win-unpacked"
        ZA="$S_DIR/node_modules/7zip-bin/win/x64/7za.exe"
        label_file="dist.files.md5.win.txt"
        platform_suffix="win32-x64"
        ;;
        arm64)
        dist_dir="dist/linux-arm64-unpacked"
        ZA="$S_DIR/node_modules/7zip-bin/linux/arm64/7za"
        label_file="dist.files.md5.txt"
        platform_suffix="linux-arm64"
        ;;
        *)
        Error "不支持的平台";
        exit 1;
        ;;
    esac
}

# 用 7za 按分片大小压缩并做单分卷兜底重命名。
# $1=zip 名（不含扩展），$2=待压缩目录，$3=分片大小（如 200m）。成功返回 0，失败返回 1。
function _zip_pack(){
    local zname=$1
    local srcdir=$2
    local split_size=$3

    "$ZA" a -tzip -bso0 -bsp0 "$zname.zip" "$srcdir" -v${split_size}
    if [ $? -ne 0 ]; then
        Error "压缩 $zname.zip 失败"
        return 1
    fi

    # 兜底：仅一个分卷时重命名为普通 .zip
    if [ -f "$zname.zip.001" ] && [ ! -f "$zname.zip.002" ]; then
        mv "$zname.zip.001" "$zname.zip"
        Info "仅一个分卷，已重命名为 $zname.zip"
    fi
    return 0
}

# 生成目录内文件 md5 标签，失败时返回非 0
# $1=目标目录 $2=标签文件
function _md5_label(){
    local dir=$1
    local out=$2
    ( set -o pipefail; find "$dir" -type f -print0 | xargs -0 -r md5sum | sort ) > "$out"
}

function pack(){
    local t_start=$(date +%s)
    local version=$(grep 'version' $S_DIR/package.json | awk -F '"' '{print $4}')
    # 所有平台统一按最大 200MB 分片压缩
    local split_size="200m"

    _detect_platform

    # 7za 由 electron-builder 依赖（7zip-bin）提供，所有平台统一使用，避免依赖系统 zip 命令
    if [ ! -f "$ZA" ]; then
        Error "未找到 7za（$ZA），请先执行 npm install"
        exit 1
    fi

    case "$(_detect_arch)" in
        x64)
        Info "开始执行 npm dist 打包命令 ...";
        npm run dist;
        CheckOption "npm run dist 执行失败";

        # 打包前删除 asar 解包目录（如 dist/win-unpacked/resources/app.asar.unpacked）
        rm -rf "$S_DIR/dist/win-unpacked/resources/app.asar.unpacked"

        cd $S_DIR/dist;

        Info "开始将 win-unpacked 打包为 repo-viewer-win32-x64-$version.zip（按 ${split_size} 分片） ...";
        rm -rf repo-viewer-win32-x64*.tar.gz repo-viewer-win32-x64*.zip repo-viewer-win32-x64*.zip.[0-9][0-9][0-9] repo-viewer-win32-x64*.z[0-9][0-9] repo-viewer-win32-x64;
        cp -rfa win-unpacked repo-viewer-win32-x64 &&
            _zip_pack repo-viewer-win32-x64-$version repo-viewer-win32-x64 "$split_size" &&
            rm -rf repo-viewer-win32-x64 &&
            Info "已经成功将 win-unpacked 打包为 repo-viewer-win32-x64-$version.zip（最大 ${split_size} 分片）";
        CheckOption "打包失败";
        ;;
        arm64)
        Info "开始执行 npm run arm 打包命令 ...";
        npm run arm;
        CheckOption "npm run arm 执行失败";

        # 打包前删除 asar 解包目录（如 dist/linux-arm64-unpacked/resources/app.asar.unpacked）
        rm -rf "$S_DIR/dist/linux-arm64-unpacked/resources/app.asar.unpacked"

        Info "开始将 linux-arm64-unpacked 打包为 repo-viewer-linux-arm64-$version.zip（按 ${split_size} 分片） ...";
        cd $S_DIR/dist && rm -rf *.AppImage *.tar.gz *.zip *.zip.[0-9][0-9][0-9] *.z[0-9][0-9] repo-viewer-linux-arm64;
        mv linux-arm64-unpacked repo-viewer-linux-arm64 &&
            _zip_pack repo-viewer-linux-arm64-$version repo-viewer-linux-arm64 "$split_size" &&
            mv repo-viewer-linux-arm64 linux-arm64-unpacked &&
            Info "已经成功将 linux-arm64-unpacked 打包为 repo-viewer-linux-arm64-$version.zip 及分片文件";
        CheckOption "打包失败";

        # linux同时打出增量包
        incr;
        ;;
        *)
        Error "不支持的平台";
        exit 1;
        ;;
    esac

    _elapsed $t_start "pack"
}

function incr(){
    _detect_platform

    # 7za 由 electron-builder 依赖（7zip-bin）提供，所有平台统一使用，避免依赖系统 zip 命令
    if [ ! -f "$ZA" ]; then
        Error "未找到 7za（$ZA），请先执行 npm install"
        exit 1
    fi

    local t_start=$(date +%s)
    local label_flag=$1
    local version=$(grep 'version' $S_DIR/package.json | awk -F '"' '{print $4}')

    cd $S_DIR;
    if [ ! -d "./$dist_dir" ]; then
         Error "构建目录不存在: ./$dist_dir，请先执行构建";
         exit 1
    fi
    if [ -n "$label_flag" ]; then
         _md5_label "./$dist_dir/" "$label_file";
         CheckOption "生成标签文件失败";
         Info "已生成标签文件: $label_file";
         _elapsed $t_start
         return 0
    fi

    # 首次没有标签文件时先生成标签作为基线，跳过本次增量包
    if [ ! -f "$label_file" ]; then
         Info "标签文件不存在，先生成标签文件: $label_file";
         _md5_label "./$dist_dir/" "$label_file";
         CheckOption "生成标签文件失败";
         Info "已生成标签文件，本次跳过增量包";
         _elapsed $t_start
         return 0
    fi

    local new_md5=$(find ./$dist_dir/ -type f | xargs md5sum | sort)
    local old_md5=$(cat "$label_file" | sort)

    if [ "$new_md5" == "$old_md5" ]; then
        Info "文件未变化"
        _elapsed $t_start
        return 0
    fi

    local incr_dir="./dist/incr"
    local diff_files=$(diff <(echo "$new_md5") <(echo "$old_md5") | grep "^< " | sed -r 's#.*\s\*?./dist#./dist#g')
    Info "文件有变化:\n$diff_files"

    local base_suffix=""
    if [ -n "${INCR_BASE_VERSION:-}" ] && [ "${INCR_BASE_VERSION}" != "$version" ]; then
        base_suffix="-from-${INCR_BASE_VERSION}"
    fi
    local incr_zip="dist/repo-viewer-$platform_suffix-$version-incr${base_suffix}.zip"

    # 清理所有历史增量包及解包目录（用通配符，兼容版本号/平台后缀变化导致的残留）
    rm -rf "$incr_dir" dist/repo-viewer[-.]*incr*.zip  && mkdir -p "$incr_dir"
    CheckOption "创建增量目录失败"

    for file in $diff_files; do
        Info "处理文件: $file"
        local rel_path=${file#./$dist_dir/}
        local rel_dir=$(dirname "$rel_path")
        mkdir -p "$incr_dir/$rel_dir"
        CheckOption "创建增量目录失败"
        cp "$file" "$incr_dir/$rel_path"
        CheckOption "复制文件失败"
    done

    Info "压缩增量文件到 $incr_zip"
    "$ZA" a -tzip -bso0 -bsp0 "$incr_zip" $incr_dir/*;
    CheckOption "压缩 $incr_zip"
    _elapsed $t_start "incr"
}

function clean(){
    _detect_platform
    Info "开始清理 $S_DIR/$dist_dir  $S_DIR/dist/incr"
    rm -rf $S_DIR/$dist_dir $S_DIR/dist/incr;
    rm -rf $S_DIR/dist/repo-viewer-*.zip $S_DIR/dist/repo-viewer-*.zip.[0-9][0-9][0-9] $S_DIR/dist/repo-viewer-*.tar.gz;
}

function push(){
    local t_start=$(date +%s)

    local branch=$(git rev-parse --abbrev-ref HEAD)
    Info "当前分支: $branch"

    git fetch origin "$branch"
    CheckOption "git fetch 失败"

    local ahead=$(git rev-list --count @{u}..HEAD 2>/dev/null)
    if [ $? -ne 0 ]; then
        Error "没有上游分支，请先设置 upstream"
        exit 1
    fi

    if [ "$ahead" -eq 0 ]; then
        Info "没有需要推送的提交"
        _elapsed $t_start
        return
    fi

    if [ "$ahead" -eq 1 ]; then
        Info "仅 1 个提交，直接推送..."
        git push origin "$branch"
        CheckOption "git push 失败"
        Info "推送成功"
        _elapsed $t_start
        return
    fi

    local messages=$(git log --reverse --format="- %s" @{u}..HEAD | awk '!seen[$0]++')

    echo ""
    echo "以下 $ahead 个提交将被 squash 为 1 个提交："
    echo "$messages"
    echo ""
    read -p "是否继续? (y/N): " confirm
    if [ "$confirm" != "y" ] && [ "$confirm" != "Y" ]; then
        Info "已取消"
        _elapsed $t_start
        return
    fi

    Info "本地领先远程 ${ahead} 个提交，开始 squash..."

    git reset --soft HEAD~$ahead
    CheckOption "git reset 失败"

    local msg=$(echo "$messages"; echo "")
    git commit -e -m "$msg"
    CheckOption "git commit 失败"

    Info "Squash 完成，开始推送..."
    git push --force-with-lease origin "$branch"
    CheckOption "git push 失败"

    Info "推送成功"
    _elapsed $t_start
}

function release(){
    local t_start=$(date +%s)

    cd "$S_DIR" || exit 1

    local version=$(grep '"version"' "$PKG" | head -1 | awk -F '"' '{print $4}')
    if [ -z "$version" ]; then
        Error "无法读取版本号"
        exit 1
    fi
    if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
        Error "版本号格式不支持: $version（期望 x.y.z）"
        exit 1
    fi
    Info "发布版本: $version"

    local dirty
    dirty=$(git status --porcelain)
    CheckOption "git status 执行失败"
    if [ -n "$dirty" ]; then
        Error "工作区存在未提交的改动，请先提交或清理后再发布"
        echo "$dirty"
        exit 1
    fi

    local branch
    branch=$(git rev-parse --abbrev-ref HEAD 2>/dev/null)
    CheckOption "获取当前分支失败"
    if [ "$branch" == "HEAD" ]; then
        Error "当前处于 detached HEAD 状态，请先切换到分支后再发布"
        exit 1
    fi
    local upstream
    if ! upstream=$(git rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null); then
        Error "当前分支没有上游分支，请先设置 upstream 并执行 ./dev.sh push"
        exit 1
    fi
    Info "当前分支: $branch（上游: $upstream）"
    git fetch origin
    CheckOption "git fetch 失败"
    local ahead behind
    ahead=$(git rev-list --count '@{u}..HEAD' 2>/dev/null)
    CheckOption "统计未推送提交失败"
    behind=$(git rev-list --count 'HEAD..@{u}' 2>/dev/null)
    CheckOption "统计远程领先提交失败"
    if [ "$ahead" -ne 0 ]; then
        Error "当前分支有 ${ahead} 个未推送提交，请先执行 ./dev.sh push"
        exit 1
    fi
    if [ "$behind" -ne 0 ]; then
        Error "当前分支落后远程 ${behind} 个提交，请先拉取并同步后再发布"
        exit 1
    fi

    local changelog="$S_DIR/change_log.txt"
    if [ ! -f "$changelog" ]; then
        Error "未找到变更日志: $changelog"
        exit 1
    fi
    if ! awk -v ver="$version" '{ line=$0; sub(/^[ \t]+/, "", line); sub(/[ \t\r]+$/, "", line); sub(/:$/, "", line); if (line == ver) found=1 } END { exit !found }' "$changelog"; then
        Error "change_log.txt 中未找到版本 ${version} 的变更记录，请先补充后再发布"
        exit 1
    fi

    if git rev-parse -q --verify "refs/tags/$version" >/dev/null 2>&1; then
        Error "本地已存在 tag: $version"
        exit 1
    fi
    local remote_tag
    if ! remote_tag=$(git ls-remote --tags origin "refs/tags/$version"); then
        Error "查询远程 tag 失败，请检查网络或远程仓库配置"
        exit 1
    fi
    if [ -n "$remote_tag" ]; then
        Error "远程已存在 tag: $version"
        exit 1
    fi

    Info "创建 tag: $version"
    git tag "$version"
    CheckOption "创建 tag 失败"

    Info "推送 tag 到远程并触发 GitHub Actions 自动发布..."
    if ! git push origin "refs/tags/$version"; then
        Error "推送 tag 失败，已删除本地 tag: $version"
        git tag -d "$version" >/dev/null 2>&1
        exit 1
    fi

    Info "已推送 tag ${version}，请前往 GitHub Actions 查看构建和 Release 发布进度"
    _elapsed $t_start
}

function chg(){
    local t_start=$(date +%s)
    local t_stamp=$(date '+%Y-%m-%d %H:%M:%S')
    local changelog="$S_DIR/change_log.txt"

    # 检查上游分支（用于对比本地未推送的提交）
    local upstream
    upstream=$(cd "$S_DIR" && git rev-parse --abbrev-ref @{u} 2>/dev/null)
    if [ -z "$upstream" ]; then
        Error "没有上游分支，请先设置 upstream"
        exit 1
    fi
    Info "对比上游: $upstream"

    # 上次执行 chg 的时间（记录在change_log.txt首行标记中，人工调整后旧记录不会被重复追加）
    local last_time
    last_time=$(head -1 "$changelog" | sed -n 's/^<!-- chg: \([0-9]\{4\}-[0-9]\{2\}-[0-9]\{2\} [0-9]\{2\}:[0-9]\{2\}:[0-9]\{2\}\) -->$/\1/p')

    # 获取范围内的提交记录（排除 merge 提交）：优先从上次执行时间开始；无记录时对比上游
    local new_entries
    if [ -n "$last_time" ]; then
        Info "从上次执行时间 $last_time 开始获取提交"
        new_entries=$(cd "$S_DIR" && git log --format="- %s" --no-merges --reverse --since="$last_time")
    else
        new_entries=$(cd "$S_DIR" && git log --format="- %s" --no-merges --reverse "@{u}..HEAD")
    fi

    if [ -z "$new_entries" ]; then
        Info "没有新的 git 提交记录"
        _elapsed $t_start
        return
    fi

    Info "发现新的提交记录："
    echo "$new_entries"

    # 将本次执行时间更新到change_log.txt首行标记（这些提交已纳入处理范围，人工调整后不再重复展示）
    if head -1 "$changelog" | grep -q '^<!-- chg: '; then
        sed -i "1c <!-- chg: $t_stamp -->" "$changelog"
    else
        sed -i "1i <!-- chg: $t_stamp -->" "$changelog"
    fi
    Info "已记录本次执行时间: $t_stamp"

    # 过滤掉已存在于 change_log.txt 中的条目，再插入到最新变更后
    local filtered=""
    while IFS= read -r entry; do
        if ! grep -qF -- "$entry" "$changelog" 2>/dev/null; then
            filtered="${filtered}${entry}"$'\n'
        fi
    done <<< "$new_entries"
    # 去掉末尾换行
    filtered=${filtered%$'\n'}

    if [ -z "$filtered" ]; then
        Info "所有条目均已存在，无需追加"
        _elapsed $t_start
        return
    fi

    Info "新增不重复的条目："
    echo "$filtered"

    # 追加到文件末尾：文件末尾无换行时补一个，避免新条目前出现多余空行
    if [ -s "$changelog" ] && [ -n "$(tail -c 1 "$changelog")" ]; then
        echo "" >> "$changelog"
    fi
    echo "$filtered" >> "$changelog"

    local count=$(echo "$filtered" | wc -l)
    Info "已追加 ${count} 条记录到 change_log.txt"
    _elapsed $t_start
}

case "$1" in
    run)
        run
        ;;
    new)
        incr_version "$2"
        ;;
    chg)
        chg
        ;;
    build)
        build
        ;;
    pack)
        pack
        ;;
    incr)
        incr "$2"
        ;;
    clean)
        clean
        ;;
    push)
        push
        ;;
    release)
        release
        ;;
    help|--help|-h)
        show_help
        ;;
    *)
       build
        ;;
esac
