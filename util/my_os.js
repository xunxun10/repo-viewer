const { spawn, execFile, execSync } = require('child_process');
const { shell } = require('electron');
const fs = require('fs');
const path = require('path');
const MyLog = require('./my_log');

// bash 路径探测结果缓存（'' 表示未找到）
let _bash_path_cache = undefined;

/**
 * 解析命令行字符串为 [程序名, 参数...]，按空格分割，单/双引号内的空格保留
 * @param {string} cmd - 命令行字符串
 * @returns {string[]}
 */
function parseCmdArgs(cmd) {
    const parts = [];
    let current = '';
    let quoteChar = '';
    for (const ch of cmd) {
        if (ch === '"' || ch === "'") {
            if (quoteChar) {
                if (ch === quoteChar) { quoteChar = ''; }
                else { current += ch; }
            } else {
                quoteChar = ch;
            }
        } else if (ch === ' ' && !quoteChar) {
            if (current) { parts.push(current); current = ''; }
        } else {
            current += ch;
        }
    }
    if (current) parts.push(current);
    return parts;
}

/**
 * 解析按文件扩展名配置的编辑器命令规则
 * 每行格式：.md=typora "%%FILE_PATH%%"，支持以 # 或 ; 开头的注释行
 * 扩展名不区分大小写，可带或不带前导点
 * @param {string} rules - 多行规则文本
 * @returns {Object<string,string>} 以 .ext 为键的命令映射
 */
function parseIdeCmdRules(rules) {
    const map = {};
    if (!rules) return map;
    for (const line of String(rules).split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
        const eqIndex = trimmed.indexOf('=');
        if (eqIndex <= 0) continue;
        let ext = trimmed.slice(0, eqIndex).trim().toLowerCase();
        const cmd = trimmed.slice(eqIndex + 1).trim();
        if (!ext || !cmd) continue;
        if (!ext.startsWith('.')) ext = '.' + ext;
        map[ext] = cmd;
    }
    return map;
}

class MyOs{

    /**
     * 获取当前操作系统类型
     * @returns mac/windows/linux
     */
    static GetOsType(){
        if(process.platform === 'darwin'){
            return 'mac'
        }else if(process.platform === 'win32'){
            return 'windows'
        }else{
            // process.platform在Linux: 返回 "linux"  FreeBSD: 返回 "freebsd"
            return 'linux'
        }
    }

    /**
     * 使用系统默认文件管理器打开目录
     * @param {*} dir_path 
     */
    static OpenDir(dir_path){
        shell.openPath(dir_path);
    }

    /**
     * 检测系统中可用的 bash 或 Git Bash 路径
     * 结果会缓存，未找到时返回空字符串
     * @returns {string}
     */
    static GetBashPath(){
        if(_bash_path_cache !== undefined){
            return _bash_path_cache;
        }
        _bash_path_cache = MyOs._DetectBashPath();
        if(_bash_path_cache){
            MyLog.Info('[bash] found bash: ' + _bash_path_cache);
        }else{
            MyLog.Info('[bash] bash not found');
        }
        return _bash_path_cache;
    }

    /**
     * 探测 bash 路径（Windows 优先 Git Bash，其他平台优先系统 bash）
     * @returns {string}
     */
    static _DetectBashPath(){
        if(process.platform === 'win32'){
            var candidates = [
                path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe'),
                path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Git', 'bin', 'bash.exe'),
                path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Git', 'bin', 'bash.exe'),
                path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'usr', 'bin', 'bash.exe'),
            ];
            for(var i = 0; i < candidates.length; i++){
                try{
                    if(candidates[i] && fs.existsSync(candidates[i])){
                        return candidates[i];
                    }
                }catch(e){}
            }
            // 通过 PATH 中的 bash.exe 查找
            try{
                var bash_out = execSync('where bash.exe', {encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore']});
                var bash_first = bash_out.split(/\r?\n/).map(function(s){ return s.trim(); }).filter(Boolean)[0];
                if(bash_first && fs.existsSync(bash_first)){
                    return bash_first;
                }
            }catch(e){}
            // 通过 git 安装位置推导 Git Bash
            try{
                var git_out = execSync('where git.exe', {encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore']});
                var git_first = git_out.split(/\r?\n/).map(function(s){ return s.trim(); }).filter(Boolean)[0];
                if(git_first){
                    var git_bin_dir = path.dirname(git_first);
                    var derived = [
                        path.join(git_bin_dir, 'bash.exe'),
                        path.join(path.dirname(git_bin_dir), 'bin', 'bash.exe'),
                        path.join(path.dirname(git_bin_dir), 'usr', 'bin', 'bash.exe'),
                    ];
                    for(var j = 0; j < derived.length; j++){
                        if(fs.existsSync(derived[j])){
                            return derived[j];
                        }
                    }
                }
            }catch(e){}
            return '';
        }

        // macOS / Linux：优先系统 bash
        var unix_candidates = ['/bin/bash', '/usr/bin/bash', '/usr/local/bin/bash', '/opt/homebrew/bin/bash'];
        for(var k = 0; k < unix_candidates.length; k++){
            try{
                if(fs.existsSync(unix_candidates[k])){
                    return unix_candidates[k];
                }
            }catch(e){}
        }
        try{
            var which_out = execSync('command -v bash', {encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore']}).trim();
            if(which_out){
                return which_out;
            }
        }catch(e){}
        return '';
    }

    /**
     * 启动独立子进程，并确认进程成功启动。
     * 部分终端模拟器在参数不兼容时会短暂启动后立即以非 0 退出，
     * 这里捕获该情况并返回 stderr，便于调用方继续尝试其它终端或向前端提示错误。
     * @param {string} program 程序路径或命令
     * @param {string[]} args 参数列表
     * @param {object} options spawn 选项
     * @param {number} verify_ms 启动确认等待时间
     * @returns {Promise<void>}
     */
    static _SpawnDetached(program, args, options = {}, verify_ms = 500){
        return new Promise(function(resolve, reject){
            var child;
            try{
                child = spawn(program, args, Object.assign({
                    detached: true,
                    stdio: ['ignore', 'ignore', 'pipe'],
                }, options));
            }catch(e){
                reject(e);
                return;
            }
            var stderr = '';
            var settled = false;
            var timer = null;
            function finish_success(){
                if(settled) return;
                settled = true;
                if(timer) clearTimeout(timer);
                try{ if(child.stderr) child.stderr.destroy(); }catch(e){}
                try{ child.unref(); }catch(e){}
                resolve();
            }
            function finish_fail(err){
                if(settled) return;
                settled = true;
                if(timer) clearTimeout(timer);
                try{ if(child.stderr) child.stderr.destroy(); }catch(e){}
                reject(err);
            }
            if(child.stderr){
                child.stderr.on('data', function(chunk){
                    if(stderr.length < 4096){
                        stderr += chunk.toString();
                    }
                });
            }
            child.on('error', function(error){
                finish_fail(new Error('spawn ' + program + ' failed: ' + error.message));
            });
            child.on('exit', function(code, signal){
                if(code === 0){
                    // 有些终端会先 fork 出实际窗口进程再以 0 退出，视为启动成功
                    finish_success();
                }else{
                    var detail = stderr.trim();
                    var msg = program + ' exited with code ' + code + (signal ? ' (signal ' + signal + ')' : '');
                    if(detail) msg += ': ' + detail;
                    finish_fail(new Error(msg));
                }
            });
            // 进程仍在运行则视为启动成功
            timer = setTimeout(finish_success, verify_ms);
        });
    }

    /**
     * 进入指定目录并打开 bash 终端
     * Windows 使用 Git Bash 打开新控制台；macOS 使用 Terminal/iTerm；Linux 使用常见终端模拟器
     * @param {string} dir_path 目标目录
     * @returns {Promise<void>}
     */
    static async OpenBash(dir_path){
        var bash_path = MyOs.GetBashPath();
        if(!bash_path){
            throw new Error('未找到 bash 或 Git Bash');
        }
        var cwd = dir_path || '';
        try{
            if(cwd && fs.existsSync(cwd) && !fs.statSync(cwd).isDirectory()){
                cwd = path.dirname(cwd);
            }
        }catch(e){}

        if(process.platform === 'win32'){
            var win_errors = [];
            // 优先使用 Git 自带的 git-bash.exe（mintty 终端），可通过 --cd 直接进入目标目录
            var git_roots = [
                path.dirname(path.dirname(bash_path)),
                path.dirname(path.dirname(path.dirname(bash_path))),
            ];
            for(var g = 0; g < git_roots.length; g++){
                var git_bash_exe = path.join(git_roots[g], 'git-bash.exe');
                if(!fs.existsSync(git_bash_exe)){
                    continue;
                }
                try{
                    await MyOs._SpawnDetached(git_bash_exe, ['--cd=' + (cwd || process.env.USERPROFILE || '')], {
                        windowsHide: false,
                    });
                    return;
                }catch(e){
                    var gb_msg = 'git-bash: ' + e.message;
                    win_errors.push(gb_msg);
                    MyLog.Error('[bash] open git-bash fail: ' + gb_msg);
                }
            }
            // 没有 git-bash.exe 时直接启动 bash.exe（继承 cwd）
            try{
                await MyOs._SpawnDetached(bash_path, ['-i'], {
                    cwd: cwd || undefined,
                    windowsHide: false,
                });
                return;
            }catch(e){
                var bash_msg = bash_path + ': ' + e.message;
                win_errors.push(bash_msg);
                MyLog.Error('[bash] open bash fail: ' + bash_msg);
            }
            throw new Error(win_errors.length > 0 ? win_errors.join('; ') : '未找到可用的 bash');
        }

        if(process.platform === 'darwin'){
            var terminal = fs.existsSync('/Applications/iTerm.app') ? 'iTerm' : 'Terminal';
            try{
                await MyOs._SpawnDetached('open', ['-a', terminal, cwd || process.env.HOME || '/']);
                return;
            }catch(e){
                MyLog.Error('[bash] open terminal fail: ' + e.message);
                throw e;
            }
        }

        // Linux：依次尝试常见终端模拟器（包含 UOS/Deepin 的 deepin-terminal）
        var linux_cwd = cwd || process.env.HOME || '/';
        var terminals = [
            {cmd: 'deepin-terminal', args: ['-w', linux_cwd]},
            {cmd: 'gnome-terminal', args: ['--working-directory=' + linux_cwd]},
            {cmd: 'konsole', args: ['--workdir', linux_cwd]},
            {cmd: 'xfce4-terminal', args: ['--working-directory=' + linux_cwd]},
            {cmd: 'mate-terminal', args: ['--working-directory=' + linux_cwd]},
            {cmd: 'tilix', args: ['--working-directory=' + linux_cwd]},
            {cmd: 'qterminal', args: ['--workdir', linux_cwd]},
            {cmd: 'lxterminal', args: ['--working-directory=' + linux_cwd]},
            {cmd: 'terminator', args: ['--working-directory=' + linux_cwd]},
            {cmd: 'ptyxis', args: ['--new-window', '--working-directory', linux_cwd]},
            {cmd: 'kitty', args: ['--directory', linux_cwd]},
            {cmd: 'alacritty', args: ['--working-directory', linux_cwd]},
            {cmd: 'urxvt', args: ['-cd', linux_cwd]},
            {cmd: 'elementary-terminal', args: ['-w', linux_cwd]},
            // x-terminal-emulator 在不同发行版指向不同终端，按常见参数依次尝试
            {cmd: 'x-terminal-emulator', args: ['--working-directory=' + linux_cwd]},
            {cmd: 'x-terminal-emulator', args: ['-w', linux_cwd]},
            {cmd: 'x-terminal-emulator', args: ['-e', bash_path], cwd: linux_cwd},
            {cmd: 'xterm', args: ['-e', bash_path], cwd: linux_cwd},
        ];
        var linux_errors = [];
        var tried_cmds = {};
        for(var i = 0; i < terminals.length; i++){
            var term = terminals[i];
            if(!MyOs._CommandExists(term.cmd)){
                continue;
            }
            tried_cmds[term.cmd] = true;
            try{
                await MyOs._SpawnDetached(term.cmd, term.args, {
                    cwd: term.cwd || undefined,
                });
                MyLog.Info('[bash] opened terminal: ' + term.cmd + ' ' + term.args.join(' '));
                return;
            }catch(e){
                var err_msg = term.cmd + ' ' + term.args.join(' ') + ' -> ' + e.message;
                linux_errors.push(err_msg);
                MyLog.Error('[bash] open terminal fail: ' + err_msg);
            }
        }
        var tried_list = Object.keys(tried_cmds);
        if(tried_list.length === 0){
            throw new Error('未找到可用的终端程序（已检测 deepin-terminal/gnome-terminal/konsole/xfce4-terminal/x-terminal-emulator/xterm 等常见终端）');
        }
        throw new Error('终端启动失败（已尝试: ' + tried_list.join(', ') + '）: ' + linux_errors.join('; '));
    }

    /**
     * 判断命令是否存在于 PATH 中（仅用于 Unix）
     */
    static _CommandExists(cmd){
        try{
            execSync('command -v ' + cmd, {stdio: 'ignore'});
            return true;
        }catch(e){
            return false;
        }
    }

    /**
     * 如果文件是txt，md等文本文件，直接使用默认应用打开；否则打开目录，并选中文件，避免直接执行危险脚本或程序
     * @param {*} file_path 
     */
    static OpenFile(file_path){
        let ext = path.extname(file_path);
        // 对于常见的非执行程序的文本文件直接打开
        var txt_exts = ['.txt', '.md', '.h', '.c', '.cpp', '.java', '.go', '.css', '.php', '.sql', '.json', '.xml', '.yml', '.yaml', '.ini', '.conf', '.cfg', '.log', 'jpg', '.png', '.gif', '.svg', '.bmp', '.webp', '.txt', '.js', '.ts', '.html', '.htm', '.vue'];
        if(txt_exts.includes(ext)){
            MyOs.OpenFileWithDefaultApp(file_path, MyOs.GetOsType());
        }else{
            MyOs.OpenDirAndSelectFile(file_path);
        }

    }

    /**
     * 根据文件扩展名从规则中获取对应的编辑器命令，未匹配时返回默认命令
     * @param {string} file_path 文件路径
     * @param {string} default_cmd 默认编辑器命令
     * @param {string} ide_cmd_rules 按扩展名配置的多行规则
     * @returns {string}
     */
    static GetIdeCmdForFile(file_path, default_cmd='', ide_cmd_rules=''){
        const ext = path.extname(file_path || '').toLowerCase();
        if(ext){
            const rules = parseIdeCmdRules(ide_cmd_rules);
            if(rules[ext]){
                return rules[ext];
            }
        }
        return default_cmd || '';
    }

    static OpenFileWithIde(file_path, dir_path='', ide_cmd='', ide_cmd_rules=''){
        // 优先使用按文件扩展名配置的编辑器命令，未匹配时沿用默认命令
        ide_cmd = MyOs.GetIdeCmdForFile(file_path, ide_cmd, ide_cmd_rules);
        if(!ide_cmd){
            if(process.platform == 'win32'){
                ide_cmd = 'code -n "%%DIR_PATH%%" -- "%%FILE_PATH%%"';
            }else if(process.platform == 'darwin'){
                ide_cmd = 'code -n "%%DIR_PATH%%" -- "%%FILE_PATH%%"';
            }else{
                ide_cmd = 'code -n "%%DIR_PATH%%" -- "%%FILE_PATH%%"';
            }
        }
        
        // 解析命令模板，去掉引号后按空格分割
        const cmdParts = parseCmdArgs(ide_cmd);
        const program = cmdParts[0];
        const args = cmdParts.slice(1).map(arg => {
            arg = arg.replace('%%FILE_PATH%%', file_path);
            if(dir_path){
                arg = arg.replace('%%DIR_PATH%%', dir_path);
            }
            return arg;
        });
        
        if (process.platform === 'win32') {
            // Windows: 通过 cmd.exe /c 启动（不加 /s），libuv 自动为含空格参数加上引号，
            // cmd.exe 按标准解析规则处理，不会剥离引号
            const child = spawn('cmd.exe', ['/c', program, ...args], { shell: false, windowsHide: true });
            child.on('error', (error) => {
                MyLog.Error(`open file with ide cmd fail: ${error.toString()}`);
            });
        } else {
            // macOS / Linux: execFile 不经过 shell，参数以数组形式传递，规避空格分词
            const child = execFile(program, args, (error) => {
                if (error) {
                    MyLog.Error(`open file with ide cmd fail: ${error.toString()}`);
                }
            });
            child.on('close', (code) => {
                MyLog.Info('[OpenFileWithIde] process exited with code: ' + code);
            });
        }
    }

    /**
     * 打开文件所在目录并选择文件
     */
    static OpenDirAndSelectFile(file_path){
        shell.showItemInFolder(`${file_path}`);
    }

    /**
     * 使用默认程序打开文件
     * @param {*} file_path 
     * @param {*} os_type 
     */
    static OpenFileWithDefaultApp(file_path, os_type){
        shell.openPath(file_path);
    }
}

module.exports = MyOs;