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
     * 进入指定目录并打开 bash 终端
     * Windows 使用 Git Bash 打开新控制台；macOS 使用 Terminal/iTerm；Linux 使用常见终端模拟器
     * @param {string} dir_path 目标目录
     */
    static OpenBash(dir_path){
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
            // 优先使用 Git 自带的 git-bash.exe（mintty 终端），可通过 --cd 直接进入目标目录
            var git_roots = [
                path.dirname(path.dirname(bash_path)),
                path.dirname(path.dirname(path.dirname(bash_path))),
            ];
            for(var g = 0; g < git_roots.length; g++){
                var git_bash_exe = path.join(git_roots[g], 'git-bash.exe');
                try{
                    if(fs.existsSync(git_bash_exe)){
                        var gb_child = spawn(git_bash_exe, ['--cd=' + (cwd || process.env.USERPROFILE || '')], {
                            detached: true,
                            stdio: 'ignore',
                            windowsHide: false,
                        });
                        gb_child.on('error', function(error){
                            MyLog.Error('[bash] open git-bash fail: ' + error.toString());
                        });
                        gb_child.unref();
                        return;
                    }
                }catch(e){}
            }
            // 没有 git-bash.exe 时直接启动 bash.exe（继承 cwd）
            var child = spawn(bash_path, ['-i'], {
                cwd: cwd || undefined,
                detached: true,
                stdio: 'ignore',
                windowsHide: false,
            });
            child.on('error', function(error){
                MyLog.Error('[bash] open bash fail: ' + error.toString());
            });
            child.unref();
            return;
        }

        if(process.platform === 'darwin'){
            var terminal = fs.existsSync('/Applications/iTerm.app') ? 'iTerm' : 'Terminal';
            var mac_child = spawn('open', ['-a', terminal, cwd || process.env.HOME || '/'], {
                detached: true,
                stdio: 'ignore',
            });
            mac_child.on('error', function(error){
                MyLog.Error('[bash] open terminal fail: ' + error.toString());
            });
            mac_child.unref();
            return;
        }

        // Linux：依次尝试常见终端模拟器
        var linux_cwd = cwd || process.env.HOME || '/';
        var terminals = [
            {cmd: 'x-terminal-emulator', args: ['--working-directory=' + linux_cwd]},
            {cmd: 'gnome-terminal', args: ['--working-directory=' + linux_cwd]},
            {cmd: 'konsole', args: ['--workdir', linux_cwd]},
            {cmd: 'xfce4-terminal', args: ['--working-directory=' + linux_cwd]},
            {cmd: 'mate-terminal', args: ['--working-directory=' + linux_cwd]},
            {cmd: 'tilix', args: ['--working-directory=' + linux_cwd]},
            {cmd: 'xterm', args: ['-e', 'bash'], cwd: linux_cwd},
        ];
        for(var i = 0; i < terminals.length; i++){
            if(!MyOs._CommandExists(terminals[i].cmd)){
                continue;
            }
            var term_child = spawn(terminals[i].cmd, terminals[i].args, {
                cwd: terminals[i].cwd || undefined,
                detached: true,
                stdio: 'ignore',
            });
            term_child.on('error', function(error){
                MyLog.Error('[bash] open terminal fail: ' + error.toString());
            });
            term_child.unref();
            return;
        }
        throw new Error('未找到可用的终端程序');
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