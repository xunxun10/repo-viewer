const { exec } = require('child_process');
const fs = require('fs');
const path = require('path');
const ini = require('ini');
const MyLog = require('../util/my_log');
const crypto = require('crypto');
const MyFile = require('../util/my_file');
const { MyDate, MyUnit } = require('../util/my_util');
const {MyDevTool} = require('../util/my_devtool');
const { url } = require('inspector');
const RepoSearch = require('./repo_search');

// 单次目录展开时并发执行的 git 进程上限，避免 ARM 等低配设备被大量子进程拖慢
const FILE_INFO_CONCURRENCY = 6;

class GitCommandApi {
    constructor(repo_url, user, password, os_type, cache_dir) {
        this.repo_url = repo_url;
        this.user = user;
        this.password = password;
        this.os_type = os_type;
        this.cache_dir = cache_dir;
        this.submodule_path_dict = null;
        this._branchDiffCache = {};   // `${base}|${target}` → { time, data }，短期缓存分支比对摘要，避免切换目标分支重复解析
        this._forkBaseCache = {};   // `${target}|${base}` → merge-base 提交hash，拉分支点固定，缓存复用

        // repo_url必须以.git结尾
        if (!repo_url.endsWith('.git')) {
            throw new Error('repo_url must end with .git');
        }

        // 如果是linux系统，环境变量中必须设置TZ
        if(this.os_type === 'linux'){
            if(!process.env.TZ){
                throw new Error('linux system must set TZ environment variable');
            }
        }

        this.repo_name = path.basename(repo_url, '.git');
        const hash = crypto.createHash('md5').update(repo_url).digest('hex');
        this.repo_path = path.join(this.cache_dir, hash);
        MyLog.Info(`git command api init, repo: ${repo_url}, os type:${this.os_type}, cache dir: ${this.cache_dir}, repo path: ${this.repo_path}`);

        this._cache_status = {
            br_name: '',
            up_time: '',
        }
    }

    /**
     * 获取repo根目录，即trunk、branches、tags的上一级目录
     * @param {*} repo_url 
     */
    GetRepoRoot(repo_url){
        if(!repo_url){
            repo_url = this.repo_url;
        }
        if(repo_url.endsWith('.git')){
            return repo_url;
        }else{
            // 找到第一个xxx.git结尾的目录位置，返回上级目录
            const index = repo_url.lastIndexOf('.git/');
            if(index === -1){
                return repo_url;
            }else{
                // 找到index之前的最后一个/的位置，返回该位置之后的字符串
                const lastIndex = repo_url.lastIndexOf('/', index);
                if(lastIndex === -1){
                    return repo_url;
                }else{
                    return repo_url.substring(0, lastIndex);
                }
            }
        }
    }

    /**
     * 获取url对应的本地路径
     * @param {*} repo_url 
     */
    GetLocalPath(repo_url){
        const [branchType, branch, filePath] = this._ExtractBranchFromUrl(repo_url);
        return path.join(this.repo_path, filePath);
    }

    GetLocalRepoPath() {
        return this.repo_path;
    }

    GetCacheStatus(){
        return this._cache_status;
    }

    /**
     * 执行git命令
     * @param {*} cmd_params 对于windows环境，注意命令中不要出现换行符，^都应该被双引号包裹
     * @param {*} cwd 
     * @param {*} log_error 
     * @param {*} use_git_bash 
     * @returns 
     */
    async _GetGitCommandResult(cmd_params, cwd = this.repo_path, log_error = true, use_git_bash = false) {
        return new Promise((resolve, reject) => {
            let cmd_str;
            if (this.os_type === 'windows'){
                if(use_git_bash){
                    const git_exe = 'git';
                    const gitBashPath = this._GetGitBashPath();
                    cmd_str = `"${gitBashPath}" -c ${JSON.stringify(git_exe + ' ' + cmd_params)}`;
                }else{
                    const git_exe = 'git.exe';
                    cmd_str = `${git_exe} ${cmd_params}`;
                }
            }else{
                const git_exe = 'git';
                cmd_str = `${git_exe} ${cmd_params}`;
            }
            MyLog.Debug(`git command: ${cmd_str}`);
            exec(cmd_str, { cwd, maxBuffer: 1024 * 1024 * 100 }, (error, stdout, stderr) => {
                if (error) {
                    error.message += `\nCommand: ${cmd_str}`;
                    reject(GitCommandApi._ProcessCommandError(error, log_error));
                } else {
                    resolve(stdout.toString());
                }
            });
        });
    }

    static _ProcessCommandError(error, log_error = true) {
        var msg = `${error.message}`;
        msg = msg.replace(/--password\s+\S+/, '--password ******');
        msg = msg.replace(/([^.;\n\r,。；])\s*\n/g, '$1; \n');
        if (log_error) {
            MyLog.Error(msg);
        }
        return msg;
    }

    /**
     * 按指定并发数执行异步任务，避免一次性启动过多 git 子进程
     * @param {Array} items 待处理列表
     * @param {number} limit 最大并发数
     * @param {Function} worker 处理函数，参数为 (item, index)
     */
    async _RunWithConcurrency(items, limit, worker) {
        const results = new Array(items.length);
        let nextIndex = 0;
        const run = async () => {
            while (true) {
                const index = nextIndex++;
                if (index >= items.length) {
                    return;
                }
                results[index] = await worker(items[index], index);
            }
        };
        const runnerCount = Math.max(1, Math.min(limit, items.length));
        await Promise.all(Array.from({ length: runnerCount }, run));
        return results;
    }

    async RefreshRepoTree(repo_url){
        const lastUpdateFile = path.join(this.repo_path, '--repo-viewer-last-update.info');
        const lastBrFile = path.join(this.repo_path, `--repo-viewer-last-branch.info`);
        if(fs.existsSync(lastUpdateFile)){
            fs.unlinkSync(lastUpdateFile);
        }
        if(fs.existsSync(lastBrFile)){
            fs.unlinkSync(lastBrFile);
        }
    }

    /**
     * 获取远程仓库的默认分支名（兼容 main / master 等）
     */
    async _GetDefaultBranch() {
        // 先确保仓库已存在且有远程引用
        if (fs.existsSync(this.repo_path)) {
            try {
                const headRef = await this._GetGitCommandResult(`symbolic-ref refs/remotes/origin/HEAD`, this.repo_path, false);
                const branch = headRef.trim().replace(/^refs\/remotes\/origin\//, '');
                if (branch) return branch;
            } catch {}
            // origin/HEAD 不存在时，直接向远端查询默认分支
            try {
                const res = await this._GetGitCommandResult(`ls-remote --symref origin HEAD`, this.repo_path, false);
                const m = String(res).match(/ref:\s*refs\/heads\/([^\s]+)\s+HEAD/);
                if (m && m[1]) return m[1];
            } catch {}
            // 最后从远端分支引用中兜底判断（优先 main，其次 master）
            try {
                const res = await this._GetGitCommandResult(`branch -r`, this.repo_path, false);
                const names = String(res).split(/\r?\n/)
                    .map(l => l.trim())
                    .filter(l => l && !/^origin\/HEAD(\s|$)/.test(l) && l.indexOf('->') === -1)
                    .map(l => l.replace(/^origin\//, ''));
                if (names.includes('main')) return 'main';
                if (names.includes('master')) return 'master';
            } catch {}
        }
        return 'master';
    }

    /**
     * 判断远端分支是否存在
     * @param {string} branch 分支名
     */
    async _RemoteBranchExists(branch) {
        if (!branch) return false;
        try {
            const res = await this._GetGitCommandResult(`rev-parse --verify --quiet refs/remotes/origin/${branch}`, this.repo_path, false);
            return !!String(res).trim();
        } catch (e) {
            return false;
        }
    }

    /**
     * 判断本地分支是否存在
     * @param {string} branch 分支名
     */
    async _LocalBranchExists(branch) {
        if (!branch) return false;
        try {
            const res = await this._GetGitCommandResult(`rev-parse --verify --quiet refs/heads/${branch}`, this.repo_path, false);
            return !!String(res).trim();
        } catch (e) {
            return false;
        }
    }

    /**
     * 获取当前本地检出的分支名，detached HEAD 时返回空字符串
     */
    async _GetCurrentBranch() {
        try {
            // 使用完整 HEAD 引用并自行去掉 refs/heads/ 前缀；
            // rev-parse --abbrev-ref / symbolic-ref --short 在分支与 tag 同名时会返回 heads/xxx
            const headRef = (await this._GetGitCommandResult(`symbolic-ref -q HEAD`, this.repo_path, false)).trim();
            return headRef.startsWith('refs/heads/') ? headRef.substring('refs/heads/'.length) : '';
        } catch (e) {
            return '';
        }
    }

    /**
     * 解析本次请求实际使用的分支：
     * - 未指定分支时使用仓库实际默认分支（main / master 等）
     * - 默认主线 URL 中的 main / master 在仓库中不存在时，回退到实际默认分支，兼容新旧地址
     * @param {string} branch_type 分支类型：master(默认主线)/branches/tags
     * @param {string} branch 分支名，可能为空
     */
    async _ResolveBranch(branch_type, branch) {
        if (branch_type === 'branches') {
            return branch || await this._GetDefaultBranch();
        }
        if (branch_type === 'tags') {
            // 指定了 tag 时直接使用；未指定（列举 tags）时用默认分支占位
            return branch || await this._GetDefaultBranch();
        }
        if (!branch) {
            return await this._GetDefaultBranch();
        }
        if (branch_type === 'master') {
            if (await this._RemoteBranchExists(branch)) {
                return branch;
            }
            const defaultBranch = await this._GetDefaultBranch();
            // 兼容旧链接中的 /master 与 /main：仓库中不存在时回退到默认分支
            if ((branch === 'main' || branch === 'master') && defaultBranch && defaultBranch !== branch
                && await this._RemoteBranchExists(defaultBranch)) {
                MyLog.Warn(`branch ${branch} not found, fallback to default branch ${defaultBranch}`);
                return defaultBranch;
            }
        }
        return branch;
    }

    /**
     * 切换并更新到指定分支/tag
     * 显式区分分支与 tag，避免同名时 git checkout 解析到错误的引用
     */
    async _CheckoutBranch(branch_type, branch) {
        if (branch_type == 'tags') {
            // 使用完整引用，避免同名本地分支干扰
            await this._GetGitCommandResult(`checkout refs/tags/${branch}`);
        } else {
            if (await this._LocalBranchExists(branch)) {
                await this._GetGitCommandResult(`checkout ${branch}`);
            } else {
                // 从远端分支创建本地分支，避免同名 tag 被优先检出
                await this._GetGitCommandResult(`checkout -b ${branch} origin/${branch}`);
            }
            await this._GetGitCommandResult(`rebase origin/${branch}`);
        }
    }

    /**
     * 从远程仓库拉取代码, 如果本地已经存在，则更新代码, 并切换到指定分支, 并切换到指定文件路径, 如果文件路径为空，则切换到仓库根目录, 如果文件路径为'./xxx/xx'则切换到仓库根目录下的xxx目录。
     * 同一个分支，只有距离上次更新时间大于指定分钟时才进行更新
     * @param {*} branch    分支信息
     * @param {*} filePath  文件路径
     * @returns {Promise<string>} 实际使用的分支名
     */
    async _CloneOrUpdateRepo(branch_type, branch, filePath, force = false) {
        MyFile.MkDir(this.cache_dir);
        const isTagsList = branch_type === 'tags' && !branch;
        const lastUpdateFile = path.join(this.repo_path, '--repo-viewer-last-update.info');
        let shouldFetch = true;

        const lastBrFile = path.join(this.repo_path, `--repo-viewer-last-branch.info`);

        if (fs.existsSync(lastUpdateFile) && !force) {
            const lastUpdateContent = fs.readFileSync(lastUpdateFile, 'utf-8');
            const lastUpdateTime = new Date(lastUpdateContent);
            const now = new Date();
            const diffMinutes = (now - lastUpdateTime) / (1000 * 60);
            // 如果距离上次更新时间小于14天（20160分钟），则不更新
            if (diffMinutes <= 20160) {
                shouldFetch = false;
                if (!this._cache_status.up_time){
                    this._cache_status.up_time = lastUpdateContent;
                }
            }
        }

        // 强制刷新时，确保重新拉取并切换
        if (force) {
            shouldFetch = true;
        }

        if (!fs.existsSync(this.repo_path)) {
            await this._GetGitCommandResult(`clone ${this.repo_url} "${this.repo_path}"`, this.cache_dir);

            // 进入到仓库根目录
            process.chdir(this.repo_path);

            var up_time = new Date().toISOString(); // ISO 8601格式，带有时区（以Z结尾，表示UTC时间）
            fs.writeFileSync(lastUpdateFile, up_time);
            this._cache_status.up_time = new Date().toISOString();
            // 克隆后当前检出的即默认分支（main 或 master）
            branch = await this._ResolveBranch(branch_type, branch);
            // 列举 tags 时解析出的只是默认分支占位，按普通分支处理，不能当作 tag 检出
            const checkoutType = isTagsList ? 'master' : branch_type;
            const currentBranch = await this._GetCurrentBranch();
            // tag 需要检出到 tag 引用；同名分支也不能视为已在目标引用上
            const onTargetBranch = checkoutType !== 'tags' && !!currentBranch && currentBranch === branch;
            if (branch && !onTargetBranch) {
                await this._CheckoutBranch(checkoutType, branch);
            }
            fs.writeFileSync(lastBrFile, `${checkoutType}:${branch}`);
            this._cache_status.br_name = branch;

            // 生成 目录名.info 文件, 记录git仓库地址
            fs.writeFileSync(this.repo_path + '.info', this.repo_url);

            this.submodule_path_dict = await this._GetSubmodulePath();
            return branch;
        }

        // 进入到仓库根目录
        process.chdir(this.repo_path);

        if (shouldFetch) {
            if (branch_type == 'tags') {
                await this._GetGitCommandResult(`fetch origin -q --prune --tags`);
            } else {
                await this._GetGitCommandResult(`fetch origin -q --prune`);
            }
            var up_time = new Date().toISOString();
            fs.writeFileSync(lastUpdateFile, up_time);
            this._cache_status.up_time = up_time;
        }

        // 拉取后再解析实际分支，确保新建的远端分支也能被识别
        branch = await this._ResolveBranch(branch_type, branch);
        // 列举 tags 时解析出的只是默认分支占位，按普通分支处理
        const checkoutType = isTagsList ? 'master' : branch_type;

        // 缓存键带分支类型，避免同名分支与 tag 互相误判为已检出
        const branchKey = `${checkoutType}:${branch}`;
        let shouldCheckout = true;
        if (fs.existsSync(lastBrFile)) {
            const lastBrContent = fs.readFileSync(lastBrFile, 'utf-8');
            if (lastBrContent === branchKey && !shouldFetch && !force) {
                shouldCheckout = false;
                if (!this._cache_status.br_name){
                    this._cache_status.br_name = branch;
                }
            }
        }

        if (shouldCheckout) {
            await this._CheckoutBranch(checkoutType, branch);
            fs.writeFileSync(lastBrFile, branchKey);
            this._cache_status.br_name = branch;
            this.submodule_path_dict = await this._GetSubmodulePath();
        }

        if (this.submodule_path_dict === null) {
            MyLog.Debug('init submodule_path_dict');
            this.submodule_path_dict = await this._GetSubmodulePath();
        }
        return branch;
    }

    /**
     * 解析url中的分支信息及分支之后的文件路径
     * 支持默认主线分支（main/master 等，URL 形如 repo.git/main/path）
     * 以及 branches/<分支>/<路径>、tags/<tag>/<路径>
     * @param {*} url 
     * @returns 返回一个元祖，第一个元素是分支类型、第二个元素是分支信息，第三个元素是文件路径
     */
    _ExtractBranchFromUrl(url) {
        url = String(url || '').replace(/\/$/, ''); // 去除末尾的/
        const marker = '.git/';
        const markerIndex = url.indexOf(marker);
        if (markerIndex === -1) {
            // 仅仓库根地址（...repo.git），未指定分支
            if (url.endsWith('.git')) {
                return ['master', '', ''];
            }
            // 兼容非标准地址，回退旧的解析逻辑
            var branchMatch = url.match(/\/(master|main|branches\/[^\/]+|tags\/[^\/]+)\/(.*)/);
            if (branchMatch) {
                const branchType = branchMatch[1].startsWith('branches/') ? 'branches' : branchMatch[1].startsWith('tags/') ? 'tags' : 'master';
                const branchName = branchType === 'master' ? branchMatch[1] : branchMatch[1].replace(/branches\//, '').replace(/tags\//, '');
                return [branchType, branchName, branchMatch[2]];
            }
            return ['master', '', ''];
        }

        const rest = url.substring(markerIndex + marker.length);
        const parts = rest.split('/');
        const first = parts[0] || '';
        if (first === 'branches' || first === 'tags') {
            const branchName = parts.length > 1 ? parts[1] : '';
            const filePath = parts.slice(2).join('/');
            return [first, branchName, filePath];
        }
        // 默认主线分支位于仓库根后的第一段（如 main / master / trunk 等）
        const branchName = first;
        const filePath = parts.slice(1).join('/');
        return ['master', branchName, filePath];
    }

    /**
     * 获取所有分支名
     * @returns 返回所有分支名，不包含 origin/HEAD 及默认分支
     */
    async _GetBranches() {
        let res = await this._GetGitCommandResult(`branch -r`);
        const defaultBranch = await this._GetDefaultBranch();
        // 返回的分支名需要去除 origin/HEAD、默认分支对应行，然后去除前缀 origin/
        return String(res).split(/\r?\n/)
            .map(line => line.trim())
            .filter(line => line && !/^origin\/HEAD(\s|$)/.test(line) && line.indexOf('->') === -1)
            .map(line => line.replace(/^origin\//, ''))
            .filter(branch => branch && branch !== defaultBranch);
    }

    async _GetTags() {
        try {
            // 获取远端tag列表（只获取远端存在的tag）
            let res = await this._GetGitCommandResult(`ls-remote --tags origin`);
            
            // 解析远端tag，排除^{}引用，只保留实际tag
            let tags = [];
            let lines = res.split('\n').filter(line => line.trim());
            
            for (let line of lines) {
                if (line.includes('refs/tags/') && !line.endsWith('^{}')) {
                    let parts = line.split('\t');
                    if (parts.length >= 2) {
                        let tagPath = parts[1].replace('refs/tags/', '');
                        if (tagPath.trim()) {
                            tags.push(tagPath);
                        }
                    }
                }
            }
            
            // 获取每个tag的最后提交时间，并按时间降序排序（限制并发，避免 tag 较多时启动过多 git 进程）
            const tagsWithDate = await this._RunWithConcurrency(tags, FILE_INFO_CONCURRENCY, async tag => {
                try {
                    // 获取tag指向的最后一次提交的日期
                    const dateRes = await this._GetGitCommandResult(`log -1 --pretty=format:"%ad" --date=iso ${tag}`);
                    const d = new Date(dateRes.trim());
                    // 如果解析失败，使用 epoch(0) 作为 fallback（保证不可用日期排在末尾）
                    return { tag, date: isNaN(d.getTime()) ? new Date(0) : d };
                } catch (error) {
                    // 如果无法获取提交时间，使用 epoch(0) 作为 fallback
                    return { tag, date: new Date(0) };
                }
            });

            // 按时间降序排序；对于相同时间，按 tag 名称升序以保证确定性
            return tagsWithDate
                .sort((a, b) => {
                    const diff = b.date.getTime() - a.date.getTime();
                    if (diff !== 0) return diff;
                    return a.tag.localeCompare(b.tag);
                })
                .map(item => item.tag);
        } catch (error) {
            MyLog.Error(`Failed to get tags: ${error.message}`);
            return [];
        }
    }

    async _GetTree(branch, filePath) {
        if(filePath == ''){
            // -l 会在同一条命令中返回文件大小，避免再为每个文件执行 cat-file -s
            var res = await this._GetGitCommandResult(`ls-tree -l --abbrev=7 ${branch}`);
        }else{
            var res = await this._GetGitCommandResult(`ls-tree -l --abbrev=7 ${branch} "${filePath}/"`);
        }
        let lines = res.split('\n').filter(line => line);
        let tree = { dirs: [], files: [] };

        lines.forEach(line => {
            // ls-tree输出格式: <mode> SP <type> SP <object> SP <size> TAB <file>，文件名可能含空格，需用TAB分割
            const parts = line.split('\t');
            const metaParts = parts[0].split(/\s+/);
            const mode = metaParts[0], type = metaParts[1], hash = metaParts[2];
            const sizeNum = type === 'blob' ? (parseInt(metaParts[3], 10) || 0) : 0;
            let curFilePath = parts.length > 1 ? parts[1] : metaParts.slice(4).join(' ');
            // 去除filePath中的前缀filePath,注意需要从第一个字符开始匹配
            // 转义filePath中的正则特殊字符（如.变成\.），防止new RegExp时误匹配
            const escapedPrefix = filePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            curFilePath = curFilePath.replace(new RegExp('^' + escapedPrefix + '/'), '');
            if (type === 'tree') {
                let cur_node = { text: curFilePath, date: '', children: ["."] };
                tree.dirs.push(cur_node);
            } else {
                let cur_node = { text: curFilePath, revision: hash, author: '', date: '', size: MyUnit.FileSizeStr(sizeNum), size_num: sizeNum };
                tree.files.push(cur_node);
            }
        });

        // 获取文件的作者和日期；限制并发数，避免 ARM 等设备同时启动过多 git 进程
        await this._RunWithConcurrency(tree.files, FILE_INFO_CONCURRENCY, async (file) => {
            // 拼接完整路径
            const full_path = path.join(filePath, file.text);
            // 如果为submodule，需要跳过
            if(this.submodule_path_dict[full_path]){
                file.author = 'submodule';
                file.date = '0000-00-00 00:00:00';
                file.size = MyUnit.FileSizeStr(0);
                file.size_num = 0;
                return;
            }
            try {
                let logRes = await this._GetGitCommandResult(`log -1 --pretty=format:"%an|%ad" --date=iso -- "${full_path}"`);
                let [author, date] = logRes.split('|');
                file.author = author;
                file.date = MyDate.GetDateStr(new Date(date), true);
            } catch (error) {
                // 捕获异常，设置默认值（文件大小已由 ls-tree -l 取得，无需重置）
                file.author = 'unknown';
                file.date = '0000-00-00 00:00:00';
                MyLog.Error(`Failed to get file info for ${full_path}: ${error.message}`);
            }
        });
        return tree;
    }

    /**
     * 解析repo_url，获取服务器根目录、库路径、库路径后的文件路径
     * @param {*} repo_url 仓库url，例如 git@github.com:wxbool/video-srt-windows.git、https://github.com/wxbool/video-srt-windows.git、ssh://github.com:8080/wxbool/video-srt-windows.git
     * @returns json对象 {server_root, repo_root, repo_path, path_without_repo}
     * server_root: 服务器根目录, 例如 ssh://github.com:8080
     * repo_root: 包含服务器地址的仓库地址，例如 ssh://github.com:8080/wxbool/video-srt-windows.git
     * repo_path: 去掉服务路径后的库路径，例如wxbool/video-srt-windows.git
     * path_without_repo: 去掉库路径的文件路径，以/开头，例如/master/a.txt
     */
    _ParseServerRoot(repo_url) {
        let server_root = '' , path_without_server = '', repo_path = '', path_without_repo = '', server_split = '/';

        if (repo_url.startsWith('http')) {
            // HTTP URLs: https://github.com/wxbool/video-srt-windows.git
            const urlObj = new URL(repo_url);
            server_root = urlObj.origin;
            path_without_server = urlObj.pathname.substring(1); // 去掉开头的'/'
        } else if (repo_url.startsWith('ssh://')) {
            // SSH URLs with protocol: ssh://github.com:8080/wxbool/video-srt-windows.git
            const sshMatch = repo_url.match(/(ssh:\/\/[^\/]+)\/(.+)/);
            if (sshMatch) {
                server_root = sshMatch[1];
                path_without_server = sshMatch[2];
            }else{
                throw new Error('Invalid ssh git url');
            }
        } else {
            // SCP-like syntax: git@github.com:wxbool/video-srt-windows.git
            const parts = repo_url.split(':');
            server_root = parts[0];
            path_without_server = parts[1];
            server_split = ':';
        }
        // 去掉服务路径后的库路径
        repo_path = path_without_server.split('.git', 1)[0] + '.git';
        // 去掉库路径的文件路径，以/开头
        path_without_repo = path_without_server.replace(repo_path, '');
        // 包含服务器地址的仓库地址
        let repo_root = `${server_root}${server_split}${repo_path}`;

        return { server_root, repo_root, repo_path, path_without_repo };
    }

    /**
     * 获取基础数据结构，包括路径对应一级目录结构、仓库根目录、服务器根目录等
     * @param {*} repo_url 仓库url，例如 git@github.com:wxbool/video-srt-windows.git、https://github.com/wxbool/video-srt-windows.git
     * @returns json对象，结构如下：
     * {
     *  "url":"git@github.com:wxbool/video-srt-windows.git/master/a.txt",
     *  "base":"wxbool/video-srt-windows.git", # 库名相对于服务器根目录的路径，库名根据第一个.git的内容生成
     *  "path":"/master/a.txt",  # 库的根到文件的路径
     *  "dirs":[ {"text":".vscode","date":"2024-06-23 11:06:26","children":["."]},...],
     *  "files":[ {"text":"LICENSE","revision":"6","author":"xxx","date":"2024-06-23 11:06:26","size":"1.05KB"},...], ...},
     *  "server_root":"git@github.com", # 服务器根目录
     *  "repo_root":"git@github.com:wxbool/video-srt-windows.git"
     * }
     */
    async GetRepoTree(repo_url = null, force = false) {
        if (!repo_url) {
            repo_url = this.repo_url;
        }
        // 提取server_root和base，server_root为服务器根目录，base为库名（相对于服务器根目录的路径）
        var { server_root, repo_root, repo_path, path_without_repo } = this._ParseServerRoot(repo_url);
        
        let base = repo_path;

        // 如果repo_url仅包含仓库地址（以.git结尾），返回初始目录结构
        if (repo_url.endsWith('.git')) {
            // 先确保仓库已就绪并解析实际默认分支（main/master 等），再返回默认主线节点
            var defaultBranch = await this._CloneOrUpdateRepo('master', '', '', force);
            return {
                url: repo_url,
                base: base,
                path: '/',
                dirs: [
                    { text: 'branches', date: '', children: ['.'] },
                    { text: 'tags', date: '', children: ['.'] },
                    { text: defaultBranch, date: '', children: ['.'] },
                ],
                files: [],
                server_root: server_root,
                repo_root: repo_root,
                local_cached: true,
            };
        }

        // 解析url中的分支信息及分支后的文件路径
        let [branchType, branch, filePath] = this._ExtractBranchFromUrl(repo_url);
        const requestedBranch = branch;
        MyLog.Info(`url: ${repo_url}, branchType: ${branchType}, branch: ${branch}, filePath: ${filePath}`);
        branch = await this._CloneOrUpdateRepo(branchType, branch, filePath, force) || branch;

        // 如果url中指定的是branches但未指定具体分支，则返回所有分支目录
        if (branchType === 'branches' && requestedBranch === '') {
            const branches = await this._GetBranches();
            // 获取每个分支的日期（限制并发，避免分支较多时启动过多 git 进程）
            const branchesWithDates = await this._RunWithConcurrency(branches, FILE_INFO_CONCURRENCY, async branch => {
                try {
                    const dateInfo = await this._GetGitCommandResult(`log -1 --pretty=format:"%ad" --date=iso origin/${branch}`);
                    const formattedDate = MyDate.GetDateStr(new Date(dateInfo), true);
                    return { branch, date: formattedDate };
                } catch (error) {
                    return { branch, date: '' };
                }
            });
            
            return {
                url: repo_url,
                base: base,
                path: '/branches',
                dirs: branchesWithDates.map(b => ({ text: b.branch, date: b.date, children: ['.'] })),
                files: [],
                server_root: server_root,
                repo_root: repo_root
            };
        }

        // 如果url中指定的是tags但未指定具体tag，则返回所有tag目录
        if (branchType === 'tags' && requestedBranch === '') {
            const tags = await this._GetTags();
            return {
                url: repo_url,
                base: base,
                path: '/tags',
                dirs: tags.map(t => ({ text: t, date: '', children: ['.'] })),
                files: [],
                server_root: server_root,
                repo_root: repo_root
            };
        }

        // 获取具体分支、文件路径的目录树
        // 显式使用完整引用，避免分支与 tag 同名时解析到错误引用
        const treeRef = branchType === 'tags' ? `refs/tags/${branch}` : `refs/heads/${branch}`;
        const tree = await this._GetTree(treeRef, filePath);
        tree.url = repo_url;
        tree.base = base;
        tree.path = path_without_repo;
        tree.server_root = server_root;
        tree.repo_root = repo_root;
        return tree;
    }

    /**
     * 获取文件指定版本的内容
     * @param {*} file_url 包含仓库路径、分支名、文件路径的url，例如 xxx/branches/master/xxx/xx/xx.txt
     * @param {*} version 
     * @returns 
     */
    async GetRepoFileContent(file_url, version = 'HEAD') {
        const [branchType, branch, filePath] = this._ExtractBranchFromUrl(file_url);
        await this._CloneOrUpdateRepo(branchType, branch, filePath);
        MyLog.Info('get content of: ' + file_url + ' with version: ' + version);
        let res = await this._GetGitCommandResult(`show ${version}:"${filePath}"`);
        return res;
    }

    // 导出文件到指定位置，dest_path为目标文件位置
    async ExportRepoFile(file_url, dest_path, version=null){
        const [branchType, branch, filePath] = this._ExtractBranchFromUrl(file_url);
        await this._CloneOrUpdateRepo(branchType, branch, filePath);
        MyLog.Info('export file: ' + file_url + ' to: ' + dest_path);
        // Ensure the destination directory exists
        MyFile.MkDir(path.dirname(dest_path));
        
        // Binary safe file export using cat-file
        const version_ref = version ? version : 'HEAD';
        if (version_ref === 'HEAD') {
            // If HEAD, we can use the file directly
            await this._GetGitCommandResult(`cat-file blob ${version_ref}:"${filePath}" > "${dest_path}"`);
            return dest_path;
        }else{
            // First, get the object hash
            const object_hash = await this._GetGitCommandResult(`rev-parse ${version_ref}:"${filePath}"`);
            // Then use git cat-file to write to a temporary location
            await this._GetGitCommandResult(`cat-file blob ${object_hash.trim()} > "${dest_path}"`);
            return dest_path;
        }
    }

    /**
     * 生成相对于仓库根目录的绝对路径
     * @param {*} branch_type 
     * @param {*} branch_name 
     * @param {*} parentDir 
     * @param {*} filePath 
     * @returns 
     */
    _GenAbsPath(branch_type, branch_name, parentDir, filePath) {
        let absPath = '';
        if (parentDir && parentDir !== '.') {
            absPath = `${parentDir}/${filePath}`;
        } else {
            absPath = filePath;
        }
        if (branch_type === 'master') {
            return `/${branch_name}/${absPath}`;
        } else {
            return `/${branch_type}/${branch_name}/${absPath}`;
        }
    }

    /**
     * 获取指定路径的提交日志导出
     * @param {*} repo_url 
     * @param {*} start_rev 起始版本号，不包含该版本
     * @param {*} end_rev 结束版本号，不包含该版本
     * @param {boolean} force 是否强制从远端拉取更新（刷新提交记录时使用）
     * @returns 返回的日志格式为 [{revision, author, date, msg, files: [{action, path, kind, text_mods, prop_mods, copy_from}]}]
     * action: A-添加，M-修改，D-删除
     * path: 文件路径，需要带上branchtype和branch信息，以/开头
     * kind: file-文件，dir-目录
     * text_mods: 是否是文本修改
     * prop_mods: 是否是属性修改
     * copy_from: 复制自哪个版本路径
     */
    async GetRepoLog(repo_url, start_rev = null, end_rev = null, force = false) {
        const [branchType, extractBranch, filePath] = this._ExtractBranchFromUrl(repo_url);
        let branch = await this._CloneOrUpdateRepo(branchType, extractBranch, filePath, force) || extractBranch;
        MyLog.Info('get log of: ' + repo_url);
        let range = "";
        let only_self = '';
        let limit = 100;
        let gitLogTarget = '';

        if (start_rev && end_rev) {
            // explicit start..end range
            range = `${start_rev}..${end_rev}`;
            gitLogTarget = range;
        } else if (!start_rev && end_rev) {
            // use end_rev^ as the starting point for git log -n 50
            gitLogTarget = `${end_rev}~1`;
        } else {
            // 如果为分支，则增加与默认分支（main/master 等）的比较参数
            if (branchType == 'branches') {
                var parent_branch = await this._GetDefaultBranch();
                // 如果分支名包含_rf_, 则 parent_branch为分支名去掉_rf_后的部分, 需要确认分支parent_branch是否存在
                if (branch.includes('_rf_')) {
                    const rfParent = branch.split('_rf_')[0];
                    // 如果parent_branch不存在，则保持为默认分支
                    const branches = await this._GetBranches();
                    if (branches.includes(rfParent)) {
                        parent_branch = rfParent;
                    }
                }
                range = `origin/${parent_branch}..origin/${branch}`;
                gitLogTarget = range;
            } else {
                // default target is the branch head
                gitLogTarget = `origin/${branch}`;
            }
            only_self = '--first-parent';
        }

        // 构建并执行 git log 命令
        const pretty = `--pretty=format:"%H|%an|%ad|%s"`;
        if (filePath == '') {
            var res = await this._GetGitCommandResult(`log ${gitLogTarget} ${only_self} -${limit} ${pretty} --date=iso`);
        } else {
            var res = await this._GetGitCommandResult(`log ${gitLogTarget} ${only_self} -${limit} ${pretty} --date=iso -- "${filePath}"`);
        }
        // 只返回提交元数据，涉及的文件列表在用户点选提交时按需加载（见 GetCommitFiles）
        let logs = res.split('\n').map(line => {
            // 如果line为空，则直接返回
            if(!line){
                return;
            }
            let [revision, author, date, msg] = line.split('|');
            let date_str = MyDate.GetDateStr(new Date(date), true);
            return { revision, author, date: date_str, msg };
        });
        if(!logs[0]){
            return [];
        }
        return logs;
    }

    /**
     * 按需获取指定提交涉及的文件列表（日志弹框点击提交时调用）
     * @param {string} repo_url 当前查看的仓库路径
     * @param {Array<string>} revisions 需要获取文件列表的提交hash
     * @returns {Object} key为提交hash，value为文件列表
     */
    async GetCommitFiles(repo_url, revisions) {
        const [branchType, extractBranch, filePath] = this._ExtractBranchFromUrl(repo_url);
        const branch = await this._CloneOrUpdateRepo(branchType, extractBranch, filePath) || extractBranch;
        if(!Array.isArray(revisions)){
            revisions = revisions ? [revisions] : [];
        }
        // 去重，避免重复查询同一个提交
        revisions = Array.from(new Set(revisions.filter(rev => rev)));
        const filesMap = {};
        await this._RunWithConcurrency(revisions, FILE_INFO_CONCURRENCY, async revision => {
            filesMap[revision] = await this._GetCommitFilesByRevision(revision, branchType, branch, filePath);
        });
        return filesMap;
    }

    /**
     * 获取单个提交涉及的文件列表
     * @param {string} revision 提交hash
     * @param {string} branchType 分支类型
     * @param {string} branch 分支名
     * @param {string} filePath 当前过滤的文件路径，为空表示整个提交
     */
    async _GetCommitFilesByRevision(revision, branchType, branch, filePath) {
        let files = [];
        // 放弃的命令：show --name-status -m --first-parent --oneline ${revision}
        // 放弃的命令：show --cc -m --name-status --oneline ${revision}
        // 放弃的命令：diff --oneline  --name-status --find-renames=80% ${revision}^@ ${revision}
        try {
            var filesRes = await this._GetGitCommandResult(`diff --oneline --name-status --find-renames=80% "${revision}^" "${revision}"`, this.repo_path, false);
            var fileLines = filesRes.split('\n').filter(line => line);
        } catch (error) {
            // 如果是第一个提交，直接显示该提交的内容
            var filesRes = await this._GetGitCommandResult(`show --name-status --oneline ${revision}`);
            // 如果是show则需要去掉第一行
            var fileLines = filesRes.split('\n').slice(1).filter(line => line);
        }
        fileLines.forEach(line => {
            // line样式为：M<tab>utils.py  或 R<num><tab>old_path<tab>new_path
            // 忽略空行和以#开头的行
            if(!line || line.startsWith('#')){
                return;
            }
            // git diff --name-status 输出使用TAB分隔，避免文件名含空格时解析错误
            const tabParts = line.split('\t');
            const statusPart = tabParts[0];
            let action = statusPart.replace(/R\d+/, 'R');
            let path = '', copy_from = '';

            if (action === 'R') {
                // 重命名格式: R<num><tab>old_path<tab>new_path
                path = tabParts[2] || '';
                copy_from = tabParts[1] || '';
            } else {
                path = tabParts.slice(1).join('\t');
            }

            // 如果filePath有值，则需要过滤掉非本文件路径的条目
            if(filePath && !path.startsWith(filePath)){
                return;
            }
            // path需要带上branchtype和branch信息
            path = this._GenAbsPath(branchType, branch, '', path);
            files.push({ action: action, path, kind: 'file', text_mods: true, prop_mods: false, copy_from: copy_from });
        });
        return files;
    }

    async GetRepoProperty(file_url, version = 'HEAD') {
        var properties = {};
        // 返回值参考
        /*
        Entering 'lib/base'
        Path: lib/base
        URL: git@github.com:xunxun10/testrepo.base.git
        CommitID: 0e78804ddad71313dd065560c481cc2bd88640f4
        Branch: main

        ...
        */
        const [branchType, branch, filePath] = this._ExtractBranchFromUrl(file_url);
        
        // ``中的\注意需要转义
        var submodule = await this._GetGitCommandResult(`config --file .gitmodules --get-regexp '^submodule\\..*\\.path' | while read path_key path_val; do url_key=$(echo $path_key | sed 's/\\.path$/.url/');  url_val=$(git config --file .gitmodules --get "$url_key");  branch_key=$(echo $path_key | sed 's/\\.path$/.branch/');  branch_val=$(git config --file .gitmodules --get "$branch_key" || echo "N/A"); commit_id=$(git ls-files -s -- "$path_val" | cut -d' ' -f2); echo "Path: $path_val"; echo "URL: $url_val"; echo "Branch (configured): $branch_val"; echo "CommitID (expected): $commit_id";  echo; done`, this.repo_path, true, true);
        if(submodule.includes('Path')){
            // 将结果中的每段数据解析为一行，格式为  lib/base   git@github.com:xxx/testrepo.base.git    0e78804ddad71313dd065560c481cc2bd88640f4
            submodule = submodule.split('\n\n');
            submodule.forEach(function(item){
                // 去掉空行并按照空行切割
                let lines = item.split('\n').filter(line => line.trim());
                if(lines.length < 4){
                    return;
                }
                // 解析path、url、commit_id,数据为冒号后的字符串
                let path = lines[0].split(':').slice(1).join(':').trim();
                let url = lines[1].split(':').slice(1).join(':').trim();
                let commit_id = lines[2].split(':').slice(1).join(':').trim();
                let branch = lines[3].split(':').slice(1).join(':').trim();
                
                // 当path包含filePath时，才需要处理
                if(!path.includes(filePath)){
                    return;
                }
                if(!properties['submodule']){
                    properties['submodule'] = '';
                }
                properties['submodule'] += `${path}  ${url}  ${branch}  ${commit_id}\n`
            })
        }
        return properties;
    }

    /**
     * 获取版本的上一个版本号
     * @param {*} version 
     * @param {*} filePath 
     * @returns 
     */
    async _GetPreVersion(version, filePath) {
        // 注意此处${version}~1不能改为使用${version}^，^可能是windows下的转义字符
        let pre_version = await this._GetGitCommandResult(`rev-list -n 1 ${version}~1 -- "${filePath}"`);
        //console.log('version:' + version + ';    pre_version: ' + pre_version);
        return pre_version.replace(/\s+/g, '');
    }

    /**
     * 获取 .gitmodules 中所有子模块信息
     * @returns {object} key为子模块路径，value为 {url, branch, commit}
     */
    async _ParseSubmodules() {
        let result = {};
        try {
            // 纯 git 命令解析 .gitmodules，避免依赖 git-bash 环境
            const text = await this._GetGitCommandResult(`config --file .gitmodules -l`, this.repo_path, false);
            const entries = {};
            String(text).split('\n').forEach(line => {
                const eq = line.indexOf('=');
                if (eq < 0) return;
                const key = line.slice(0, eq).trim();
                const val = line.slice(eq + 1).trim();
                const m = key.match(/^submodule\.([^=]+)\.(path|url|branch)$/);
                if (!m) return;
                entries[m[1]] = entries[m[1]] || {};
                entries[m[1]][m[2]] = val;
            });
            Object.values(entries).forEach(info => {
                if (info.path) {
                    result[info.path] = { url: info.url || '', branch: info.branch || 'N/A', commit: '' };
                }
            });
            // 从 git ls-files -s 中提取当前跟踪的子模块提交号(gitlink)
            const lsRes = await this._GetGitCommandResult(`ls-files -s`, this.repo_path, false);
            String(lsRes).split('\n').forEach(line => {
                const m = String(line).trim().match(/^160000\s+([0-9a-f]+)\s+\d+\s+(.+)$/);
                if (m && result[m[2]]) {
                    result[m[2]].commit = m[1];
                }
            });
        } catch (error) {
            MyLog.Warn(`解析子模块列表失败: ${error.message}`);
        }
        return result;
    }

    /**
     * 判断某版本下指定路径是否为子模块(git 外链, gitlink)
     */
    async _IsSubmoduleAt(version, filePath) {
        try {
            const res = await this._GetGitCommandResult(`ls-tree ${version} -- "${filePath}"`, this.repo_path, false);
            return /^160000\s+commit\s/.test(String(res).trim());
        } catch (error) {
            return false;
        }
    }

    /**
     * 获取某版本下子模块指向的提交号
     */
    async _GetSubmoduleCommitAt(version, filePath) {
        try {
            const res = await this._GetGitCommandResult(`ls-tree ${version} -- "${filePath}"`, this.repo_path, false);
            const m = String(res).trim().match(/^160000\s+commit\s+([0-9a-f]+)/);
            return m ? m[1] : '';
        } catch (error) {
            return '';
        }
    }

    /**
     * 获取子模块在两个版本间的指针(提交号)变化，代替无意义的文本 diff
     */
    async _GetSubmodulePointerDiff(filePath, begin, end) {
        const subs = await this._ParseSubmodules();
        const info = subs[filePath] || { url: '(未知)', branch: 'N/A' };
        const oldCommit = begin ? await this._GetSubmoduleCommitAt(begin, filePath) : '';
        const newCommit = end ? await this._GetSubmoduleCommitAt(end, filePath) : '';
        const format = (tag, commit) =>
`Path: ${filePath}
URL: ${info.url}
Branch: ${info.branch}
CommitID(${tag}): ${commit || '(未知)'}
`;
        return {
            title: `${filePath} 子模块指针变更`,
            pre: format('旧版本', oldCommit),
            new: format('新版本', newCommit),
        };
    }

    /**
     * 获取两个版本及其之间的变更差异
     * @param {*} file_url 
     * @param {*} begin 注意，需要获取的变更包含begin版本的提交
     * @param {*} end  注意，需要获取的变更包含end版本的提交
     * @returns 
     */
    async GetRepoFileDiff(file_url, begin=null, end=null) {
        var pre_content = '', new_content = '';
        var begin_title = '', end_title = '';
        const [branchType, branch, filePath] = this._ExtractBranchFromUrl(file_url);
        await this._CloneOrUpdateRepo(branchType, branch, filePath);
        // 子模块(git 外链)不做文本 diff，展示其指针(提交号)变化
        const bindRef = end || begin;
        if (bindRef && await this._IsSubmoduleAt(bindRef, filePath)) {
            return await this._GetSubmodulePointerDiff(filePath, begin, end);
        }
        if(begin){
            // pre_version 为begin的上一个版本号，注意需要去除空行及空格
            var begin = await this._GetPreVersion(begin, filePath);
            var pre_content = await this.GetRepoFileContent(file_url, begin);
            begin_title = begin.substring(0, 7);
        }
        if(end){
            var new_content = await this.GetRepoFileContent(file_url, end);
            end_title = end.substring(0, 7);
        }
        return { title: `${filePath} ${begin_title}:${end_title}`, pre: pre_content, new: new_content };
    }

    /**
     * 获取两个版本及其之间的属性变更差异
     * @param {*} file_url 
     * @param {*} begin 注意，需要获取的变更包含begin版本的提交
     * @param {*} end 注意，需要获取的变更包含
     * @returns 
     */
    async GetRepoPropertyDiff(file_url, begin, end) {
        const [branchType, branch, filePath] = this._ExtractBranchFromUrl(file_url);
        await this._CloneOrUpdateRepo(branchType, branch, filePath);
        let pre_prop = await this.GetRepoProperty(file_url, begin);
        let new_prop = await this.GetRepoProperty(file_url, end);
        return { title: `${file_url} ${begin}:${end}`, pre: pre_prop, new: new_prop };
    }

    /**
     * 获取可进行分支比对的分支列表（含默认主线 main/master 及其余远端分支）
     * @param {string} selUrl 当前选中的仓库路径
     * @returns {Promise<{baseRoot, baseBranchName, defaultBranch, branches:[{name,url}]}>}
     */
    async GetBranchList(selUrl){
        if(!fs.existsSync(this.repo_path)){
            await this._CloneOrUpdateRepo('master', '', '');
        }
        // 当前分支：本地工作副本 HEAD 即当前树上展示的分支
        let baseBranchName = await this._GetCurrentBranch();
        if(!baseBranchName){ baseBranchName = await this._GetDefaultBranch(); }

        // 所有远端分支（去除 origin/HEAD 及 origin/xxx -> 解析行）
        let res = '';
        try { res = await this._GetGitCommandResult(`branch -r`, this.repo_path, false); } catch(e) { res = ''; }
        const names = String(res).split('\n')
            .map(l => l.trim())
            .filter(l => l && l.indexOf('origin/HEAD') === -1 && l.indexOf('->') === -1)
            .map(l => l.replace(/^origin\//, ''));

        const seen = {};
        const branches = [];
        // 默认主线优先
        let defaultBranch = await this._GetDefaultBranch();
        if(defaultBranch && !seen[defaultBranch]){
            branches.push({ name: defaultBranch, url: defaultBranch });
            seen[defaultBranch] = true;
        }
        for(const n of names){
            if(n && !seen[n]){ branches.push({ name: n, url: n }); seen[n] = true; }
        }
        // 若当前分支未在列表（如 detached HEAD），补到最前
        if(!seen[baseBranchName]){
            branches.unshift({ name: baseBranchName, url: baseBranchName });
        }

        // 若当前分支名含 _rf_，默认与去掉 _rf_ 及之后内容的分支比对；该分支不存在则退回主线
        if(baseBranchName.indexOf('_rf_') !== -1){
            const parentName = baseBranchName.split('_rf_')[0];
            if(seen[parentName]){ defaultBranch = parentName; }
        }

        return {
            baseRoot: baseBranchName,
            baseBranchName,
            defaultBranch: defaultBranch || baseBranchName,
            branches
        };
    }

    /**
     * 比对两个分支，返回变更文件列表
     * 目标/源均用远端 ref（origin/<分支>）以保证 ref 一定存在
     * @param {string} baseRoot 源分支名
     * @param {string} targetRoot 目标分支名
     * @returns {Promise<Array>} [{status, path, baseUrl, targetUrl}]，url 形如 "分支:路径"
     */
    async CompareBranches(baseRoot, targetRoot, compareMode = 'base'){
        if(!fs.existsSync(this.repo_path)){
            await this._CloneOrUpdateRepo('master', '', '');
        }
        // 目标分支(如main)作为"源"/基线，当前分支作为"新"
        // compareMode: 'base'=与目标分支拉分支时的merge-base提交比对(默认); 'latest'=与目标分支最新版比对
        const latest = compareMode === 'latest';
        const forkBase = latest ? `origin/${targetRoot}` : (await this._ResolveForkBase(targetRoot, baseRoot));

        const cacheKey = latest
            ? `${baseRoot}|${targetRoot}|latest`
            : `${baseRoot}|${targetRoot}|base@${forkBase || 'HEAD'}`;
        const hit = this._branchDiffCache[cacheKey];
        const MAX_AGE = 60 * 1000;
        if(hit && (Date.now() - hit.time) < MAX_AGE){ return hit.data; }

        const res = await this._GetGitCommandResult(`diff --name-status --find-renames=80% "${forkBase}" "origin/${baseRoot}"`, this.repo_path, false)
            .catch(e => { throw new Error(e); });
        const data = GitCommandApi._ParseNameStatus(res, targetRoot, baseRoot);
        // base 模式下，旧/源侧固定到 merge-base 提交，文件级 diff 据此取拉分支时的内容
        if(!latest && forkBase){
            const prefix = targetRoot + ':';
            for(const it of data){
                if(it.baseUrl && it.baseUrl.indexOf(prefix) === 0){
                    it.baseUrl = forkBase + it.baseUrl.substring(prefix.length);
                }
            }
        }
        this._branchDiffCache[cacheKey] = { time: Date.now(), data };
        return data;
    }

    /**
     * 解析当前分支相对目标分支的拉分支提交（merge-base），即目标分支在拉分支时的版本
     */
    async _ResolveForkBase(targetRoot, baseRoot){
        const key = `${targetRoot}|${baseRoot}`;
        if(this._forkBaseCache[key]){ return this._forkBaseCache[key]; }
        let base = null;
        try{
            const out = await this._GetGitCommandResult(`merge-base "origin/${targetRoot}" "origin/${baseRoot}"`, this.repo_path, false);
            base = String(out || '').trim();
        }catch(e){ base = null; }
        this._forkBaseCache[key] = base;
        return base;
    }

    /**
     * 解析 git diff --name-status 输出为变更文件列表
     * 注意：调用时已按「目标分支为源」交换传参，故本函数中 baseRoot 实为"旧/源"侧、targetRoot 实为"新"侧
     * @param {string} text
     * @param {string} baseRoot 旧/源侧分支名（传入的 targetRoot）
     * @param {string} targetRoot 新侧分支名（传入的 baseRoot）
     */
    static _ParseNameStatus(text, baseRoot, targetRoot){
        const list = [];
        const lines = String(text || '').split(/\r?\n/);
        for(const ln of lines){
            if(!ln.trim()) continue;
            // git diff --name-status 使用 TAB 分隔，避免文件名含空格时解析错误
            const parts = ln.split('\t');
            const st = parts[0] || '';
            let status = st.replace(/R\d+/, 'R').replace(/C\d+/, 'C');
            if(!status) continue;

            let path, baseUrl, targetUrl;
            if(status === 'R' || status === 'C'){
                // 重命名/复制: R<num>\told_path\tnew_path
                const oldPath = parts[1] || '';
                const newPath = parts[2] || oldPath;
                path = newPath;
                baseUrl = `${baseRoot}:${oldPath}`;
                targetUrl = `${targetRoot}:${newPath}`;
            }else{
                path = parts.slice(1).join('\t');
                baseUrl = `${baseRoot}:${path}`;
                targetUrl = `${targetRoot}:${path}`;
            }
            if(!path) continue;
            list.push({ status, path, baseUrl, targetUrl });
        }
        return list;
    }

    /**
     * 获取单个文件的跨分支差异内容（两侧取各自分支 HEAD）
     * @param {string} baseUrl 源分支 url，形如 "分支:路径"，可为空字符串
     * @param {string} targetUrl 目标分支 url，形如 "分支:路径"，可为空字符串
     * @returns {Promise<{title, pre, new}>}
     */
    async GetBranchFileDiff(baseUrl, targetUrl){
        if(!fs.existsSync(this.repo_path)){
            await this._CloneOrUpdateRepo('master', '', '');
        }
        let pre = '', new_content = '';
        if(baseUrl){
            try { pre = await this._GetGitCommandResult(`show "${baseUrl}"`, this.repo_path, false); } catch(e){ pre = ''; }
        }
        if(targetUrl){
            try { new_content = await this._GetGitCommandResult(`show "${targetUrl}"`, this.repo_path, false); } catch(e){ new_content = ''; }
        }
        return { title: `${baseUrl || '(none)'} ↔ ${targetUrl || '(none)'}`, pre: pre, new: new_content };
    }

    // 自动检测 Git Bash 路径
    _GetGitBashPath() {
        try {
            // 尝试常见安装路径
            const commonPaths = [
                'C:\\Program Files\\Git\\bin\\bash.exe',
                'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
                'C:\\Program Files\\Git\\usr\\bin\\bash.exe'
            ];

            for (const path of commonPaths) {
                if (require('fs').existsSync(path)) {
                    return path;
                }
            }

            // 通过环境变量查找
            const gitPath = execSync('where git', { encoding: 'utf-8' }).split('\r\n')[0];
            if (gitPath) {
            return path.join(path.dirname(gitPath), 'bash.exe');
            }
            throw new Error('未找到 Git Bash，请确保已安装 Git');
        } catch {
            throw new Error('无法定位 Git Bash 路径');
        }
    }

    /**
     * 获取子模块路径，返回dict（key为子模块路径，value为true）
     * 直接解析 .gitmodules：`git submodule status` 会串行启动多个 git 子进程，
     * Windows/低配设备上耗时可达 1~2 秒，导致含子模块的仓库打开明显变慢；
     * 这里只判断路径是否为子模块，不需要状态和 commit id。
     */
    async _GetSubmodulePath(){
        let submodule_path_dict = {};
        try {
            const gitmodulesPath = path.join(this.repo_path, '.gitmodules');
            if (!fs.existsSync(gitmodulesPath)) {
                return submodule_path_dict;
            }

            const cfg = ini.parse(fs.readFileSync(gitmodulesPath, 'utf-8'));
            Object.keys(cfg).forEach(key => {
                // 节名格式：submodule "lib/base"
                if(!/^submodule\s+/i.test(key)){
                    return;
                }
                const item = cfg[key];
                if(!item || !item.path){
                    return;
                }
                // 需要将path分割符按照os类型进行转换，与 _GetTree 中的 full_path 保持一致
                let subPath = item.path;
                if(this.os_type == 'windows'){
                    subPath = subPath.replace(/\//g, '\\');
                }
                submodule_path_dict[subPath] = true;
            });
        } catch (error) {
            MyLog.Warn(`获取子模块路径失败: ${error.message}`);
        }
        return submodule_path_dict;
    }

    /**
     * 搜索仓库文件 - 公开方法
     * @param {string} searchUrl - 搜索起始 URL（含分支和路径信息）
     * @param {RegExp} pattern - 编译后的正则
     * @returns {Promise<{matched: array}>}
     */
    async SearchFiles(searchUrl, pattern) {
        const [branchType, extractBranch, filePath] = this._ExtractBranchFromUrl(searchUrl);
        const br = await this._CloneOrUpdateRepo(branchType, extractBranch, filePath) || extractBranch;
        // 显式使用完整引用，避免分支与 tag 同名时解析到错误引用
        const brRef = branchType === 'tags' ? `refs/tags/${br}` : `refs/heads/${br}`;

        return RepoSearch.SearchInGit(this, brRef, filePath, pattern);
    }
}

module.exports = GitCommandApi;
