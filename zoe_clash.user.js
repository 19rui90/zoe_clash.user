// ==UserScript==
// @name         ZOE - Clash Screenshot
// @namespace    https://www.managerzone.com/
// @version      1.2.7.1.1
// @description  Gera imagens do Clash Matcher com upload e guestbook
// @author       ruisimoes
// @license      MIT
// @match        https://www.managerzone.com/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=managerzone.com
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        unsafeWindow
// @grant        GM_xmlhttpRequest
// @require      https://cdn.jsdelivr.net/npm/html2canvas@1.4.1/dist/html2canvas.min.js
// @connect      greasefork.org
// @connect      statsxente.com
// @connect      script.google.com
// @connect      script.googleusercontent.com
// @connect      api.github.com
// @connect      raw.githubusercontent.com
// @connect      ibb.co
// @connect      api.imgbb.com
// @connect      catbox.moe
// @connect      pomf.lain.la
// @connect      ouo.io
// @connect      ouo.press
// @updateURL   https://raw.githubusercontent.com/19rui90/zoe_clash.user/main/zoe_clash.user.js
// @downloadURL https://raw.githubusercontent.com/19rui90/zoe_clash.user/main/zoe_clash.user.js
// @supportURL  https://greasefork.org/scripts/588299/feedback
// ==/UserScript==

// const TEMP_DISABLE_EXISTING_POST_CHECK
// showWhatsNew()
// TESTE TEMPORÁRIO — APAGAR DEPOIS: força o caminho do fallback


(function () {
    'use strict';

    // Garantir que o botão de teste de chat (zoe-chat-test-icon) está sempre oculto
    try {
        const hideStyle = document.createElement('style');
        hideStyle.textContent = '#zoe-chat-test-icon { display: none !important; }';
        document.head.appendChild(hideStyle);
    } catch(e) {}

    const GOOGLE_APPS_SCRIPT_URL = 'https://script.google.com/macros/s/AKfycbyarG7vxhtbwBO1cLEzYp5LcLhY45QkQYMXMuklB1aEvIb2RCIO8hKlAl-plzCVy984/exec';
    const REMOTE_LOG_ACTION = 'clashLog';
    // Guarda a jornada inteira: com 600 o início da execução era cortado e o
    // log enviado para o Sheets começava a meio (ex.: seq 532 de 1131). A
    // corrida mais pesada até hoje teve 1131 entradas (~300 chars cada), por
    // isso 12000 deixa ~10x de margem (≈4 MB em memória).
    const ZOE_LOG_MAX_ENTRIES = 12000;
    const ZOE_LOG_MAX_TEXT = 3000;
    const zoeLogBuffer = [];
    let zoeLogSeq = 0;

    function zoeRedactLogText(value) {
        let text = String(value);
        text = text.replace(/data:image\/[a-z]+;base64,[A-Za-z0-9+/=]+/gi, 'data:image/[base64 omitted]');
        text = text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]');
        text = text.replace(/(password|passwd|pwd|token|cookie|sessionid|session_id|authorization)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]');
        text = text.replace(/[A-Za-z0-9+/=]{500,}/g, '[base64 omitted]');
        if (text.length > ZOE_LOG_MAX_TEXT) text = text.slice(0, ZOE_LOG_MAX_TEXT) + '…[truncated]';
        return text;
    }

    function zoeFormatLogArg(arg) {
        try {
            if (arg instanceof Error) return zoeRedactLogText(arg.stack || (arg.name + ': ' + arg.message));
            if (typeof arg === 'string') return zoeRedactLogText(arg);
            if (arg === null || arg === undefined || typeof arg === 'number' || typeof arg === 'boolean') return String(arg);
            if (typeof arg === 'object') {
                try { return zoeRedactLogText(JSON.stringify(arg)); }
                catch(e) { return zoeRedactLogText(String(arg)); }
            }
            return zoeRedactLogText(String(arg));
        } catch(e) {
            return '[unserializable]';
        }
    }

    (function hookZoeConsole() {
        ['log', 'info', 'warn', 'error'].forEach(level => {
            const original = console[level];
            if (typeof original !== 'function') return;
            try {
                console[level] = function() {
                    try {
                        const msg = Array.prototype.slice.call(arguments).map(zoeFormatLogArg).join(' ');
                        zoeLogBuffer.push({ seq: ++zoeLogSeq, ts: new Date().toISOString(), level: level, msg: msg });
                        if (zoeLogBuffer.length > ZOE_LOG_MAX_ENTRIES) zoeLogBuffer.shift();
                    } catch(e) {}
                    return original.apply(console, arguments);
                };
            } catch(e) {}
        });
    })();

    // Seq da entrada mais antiga que ainda existe no buffer.
    function zoeLogOldestSeq() {
        return zoeLogBuffer.length ? zoeLogBuffer[0].seq : zoeLogSeq + 1;
    }

    // Entradas desde startSeq (exclusive). Se o buffer rebentou a meio da
    // jornada as mais antigas já não existem: em vez de enviar um log cortado
    // sem aviso, mete-se à frente uma entrada a dizer quantas faltam e de que
    // seq. A lacuna fica visível no Sheets em vez de ficar escondida.
    function zoeLogEntriesFor(startSeq) {
        const from = Math.max(0, Number(startSeq) || 0);
        const entries = zoeLogBuffer.filter(entry => entry.seq > from);
        const expected = from + 1;
        const oldest = zoeLogOldestSeq();
        if (!entries.length || oldest <= expected) return entries;
        const missing = oldest - expected;
        console.warn('ZOE Log: buffer cheio (' + ZOE_LOG_MAX_ENTRIES + ' entradas) — ' + missing +
            ' entrada(s) antigas fora do log (seq ' + expected + '..' + (oldest - 1) + ')');
        return [{
            seq: from,
            ts: entries[0].ts,
            level: 'warn',
            msg: 'ZOE Log: buffer cheio (ZOE_LOG_MAX_ENTRIES=' + ZOE_LOG_MAX_ENTRIES + ') — ' + missing +
                 ' entrada(s) antigas (seq ' + expected + '..' + (oldest - 1) +
                 ') não foram guardadas; o log a partir de seq ' + oldest + ' está completo'
        }].concat(entries);
    }

    const FED_USERNAMES_KEY = 'zoe_fed_usernames';
    const FED_ID_KEY = 'zoe_our_fed_id';
    const FED_NAME_KEY = 'zoe_our_fed_name';
    const IMGBB_KEY = 'f6f8b2c947f5e122f3e234a39d654110';
    const IMGBB_ALBUM_ID = '2g1mDz';
    const LANGUAGE_KEY = 'zoe_language';

    // --- "Novidades nesta versão" ---
    // A janela mostra-se uma vez por versão: quando a versão gravada no marcador
    // não é a que está a correr. Como numa instalação nova não existe marcador,
    // também aparece aí. Fechar ("Entendi" ou ✕) grava a versão, pelo que nunca
    // volta a aparecer nesta versão — só quando sair uma versão diferente.
    const WELCOME_SEEN_KEY = 'zoe_welcome_seen_version';

    // Tipo de cada ponto da janela "Novidades nesta versão": 'new' (novidade) ou
    // 'improvement' (melhoria). A ordem de escrita não importa: as novidades são
    // sempre mostradas primeiro que as melhorias.
    const WHATS_NEW_TYPES = ['improvement', 'new', 'improvement', 'improvement', 'new', 'improvement', 'improvement', 'improvement', 'improvement', 'improvement', 'improvement', 'improvement', 'new', 'new', 'improvement', 'new'];

    // Pontos da versão que está a correr: números dos whatsNewN que lhe pertencem.
    // A versão não está escrita aqui — é sempre a do @version (SCRIPT_VERSION),
    // pelo que basta mudar o @version. Ao lançar uma versão nova reescreve-se esta
    // lista com os pontos novos e os pontos da anterior passam para WHATS_NEW_OLD.
    const WHATS_NEW_CURRENT = [14, 13, 5, 6, 8, 10];

    // Pontos de versões anteriores (versão -> números dos whatsNewN), para o 🆕 do
    // Histórico de versões conseguir abrir também a lista das versões antigas.
    // Fica vazio enquanto só existir uma versão com esta janela.
    const WHATS_NEW_OLD = { '1.2.7.0': [1, 2, 3, 4] };

    // --- Localization System ---
    const TRANSLATIONS = {
        pt: {
            language: 'Português',
            flag: 'pt',
            configClash: 'Config Clash',
            clashType: 'Tipo de Clash',
            elo: 'Pontuação ELO',
            best: 'Melhor Combinação',
            offer: 'Sacrificar Equipas',
            teamsOffered: 'Equipas Oferecidas',
            showUsers: 'Mostrar',
            tableWidth: 'Largura da Tabela',
            imgSize: 'Tamanho da Imagem',
            showTeams: 'Mostrar Equipas',
            showElo: 'Mostrar ELO',
            showLmv: 'Mostrar LMV',
            showStats: 'Mostrar Estatísticas',
            guestbookTemplate: 'Template do Guestbook',
            imgExpiration: 'Expiração da Imagem (dias)',
            askBeforePost: 'Perguntar antes de publicar',
            imgScale: 'Escala da Imagem',
            autoChineseSwitch: 'Auto-switch chinês',
            boardType: 'Tipo de Board',
            autoRun: 'AutoRun',
            autoRunBefore: 'Executar AutoRun antes (horas)',
            autoMessage: 'Lembrete do Desafio',
            autoMessageBefore: 'Executar Lembrete do Desafio antes (horas)',
            autoMessageTemplate: 'Template do Lembrete do Desafio',
            chatToManagers: 'Mensagem Privada para Managers',
            chatTemplate: 'Template de Mensagem Privada',
            save: 'Guardar',
            cancel: 'Cancelar',
            soccer: 'Futebol',
            hockey: 'Hoquei',
            federation: 'Federação',
            team: 'Equipa',
            saveSettings: 'Definições guardadas!',
            settingsError: 'Erro ao guardar definições',
            visibleColumns: 'Colunas visíveis',
            small: 'Pequena',
            normal: 'Normal',
            large: 'Grande',
            xlarge: 'Muito grande',
            xxlarge: 'Enorme',
            resolution: 'Resolução',
            quality: 'Qualidade',
            deleteImageAfter: 'Apagar a imagem após',
            after1Week: '1 semana',
            after2Weeks: '2 semanas',
            after3Weeks: '3 semanas',
            after1Month: '1 mês',
            after2Months: '2 meses',
            after3Months: '3 meses',
            after6Months: '6 meses',
            auto: 'Envio Automático',
            run: 'Executar',
            hoursBeforeNextRound: 'horas antes da próxima jornada',
            autoMessage: 'Lembrete do Desafio',
            suggestions: 'Sugestões',
            checkUpdates: 'Verificar atualizações',
            versionHistory: 'Histórico de versões',
            sendMessageTo: 'Enviar para',
            none: 'Nenhuma',
            open: 'Aberto',
            federationMembers: 'Membros da Federação',
            firstTeamMembers: 'Membros da 1ª Equipa',
            users: 'Usuários',
            teams: 'Equipas',
            pointsMatches: 'Pontos/Partidas',
            askBefore: 'Confirmar antes de publicar',
            message: 'Publicação no Painel',
            chat: 'Mensagem Privada',
            noImageWarning: '⚠ Nenhuma imagem será publicada (falta *image* ou *image_stats* na publicação)',
            teamsUsers: 'Equipas / User',
            chatTooltip: 'Ao ativar esta opção, quando a imagem é publicada no painel com sucesso, cada manager da sua federação receberá uma mensagem privada com os dados do seu próprio desafio (1 mensagem por manager por jornada).',
            guestbookTooltip: 'Publica a imagem do clash no painel da federação. A mensagem segue o template configurado.',
            autoRunTooltip: 'Executa a publicação no painel de mensagens automaticamente num horário programado.',
            autoMessageTooltip: 'Envia uma mensagem automática aos managers da federação com o alinhamento dos desafios, num horário programado.',
            chineseTooltip: 'Mostra "Utilizadores" se o rival for chinês',
            selectedCount: 'selecionadas',
            sendSuggestions: 'Envia-me Sugestões',
            imageQuality: 'Qualidade da imagem gerada',
            templateModalTitle: 'Editar Publicação no Painel',
            templateModalSave: 'Guardar',
            templateModalCancel: 'Cancelar',
            confirmMessageLabel: 'Confirmar Mensagem',
            confirmMessageTooltip: 'Pedir confirmação antes de publicar a mensagem no painel',
            confirmMessageTitle: 'Confirmar mensagem antes de publicar',
            confirmMessageSend: 'Enviar',
            confirmMessageMakeDefault: 'Tornar esta mensagem padrão',
            confirmMessageEmpty: 'A mensagem está vazia — nada foi publicado.',
            confirmMessagePreview: 'Pré-Vizualização',
            confirmMessagePreviewTitle: 'Pré-vizualização da mensagem',
            confirmMessageTemplateHint: 'Escreve a mensagem com as variáveis (*round*, *image_stats*, *url*); a Pré-Vizualização mostra o texto final que vai ser publicado.',
            availableVariables: 'Variáveis disponíveis:',
            variableRound: '*round* - Número da jornada',
            variableSeason: '*season* - Temporada',
            variableDivision: '*division* - Divisão',
            variableRival: '*rival* - Nome do rival',
            variableImage: '*image* - Imagem do confronto',
            variableImageStats: '*image_stats* - Imagem com estatísticas',
            variableElo: '*elo* - Bloco ELO/LMV',
            variableMatches: '*matches* - Lista de confrontos',
            varDescRound: 'Jornada',
            varDescSeason: 'Época',
            varDescDivision: 'Divisão',
            varDescRival: 'Federação Adversária',
            varDescImage: 'Tabela',
            varDescImageStats: 'Tabela com Estatísticas',
			varDescUrl: 'Endereço da imagem',
            chatModalTitle: 'Mensagem Privada',
            chatModalTest: 'Pré-Vizualização',
            chatModalVariables: 'Variáveis:',
            chatModalUser: '*user* - Nome do usuário',
            chatModalTeam: '*team* - Nome da equipa',
            chatModalElo: '*elo* - ELO',
            chatModalLmv: '*LMV* - LMV',
            chatModalUserRival: '*user_rival* - Nome do usuário rival',
            chatModalTeamRival: '*team_rival* - Nome da equipa rival',
            chatModalEloRival: '*elo_rival* - ELO rival',
            chatModalLmvRival: '*LMV_rival* - LMV rival',
            chatModalEloDif: '*elo_dif* - Diferença de ELO',
            chatModalLmvDif: '*LMV_dif* - Diferença de LMV',
            chatModalExample: 'Exemplo',
            chatModalOutput: 'Resultado',
            chatModalLimit: 'Só é possível enviar 1 mensagem por jornada a cada manager.',
            chatModalOurFed: '(nossa federação)',
            chatModalRivalFed: '(federação rival)',
            chatModalDifBetween: '(diferença entre as duas equipas)',
            chatModalRoundEquals: '*round* = Jornada',
            chatModalSeasonEquals: '*season* = Época',
            chatModalDivisionEquals: '*division* = Divisão',
            chatModalUserHere: '*user*, aqui tens o teu confronto!',
            chatModalUserTeam: '*user* (*team*) - ELO (*elo*) - LMV (*LMV*)',
            chatModalUserRivalTeam: '*user_rival* (*team_rival*) - ELO (*elo_rival*) - LMV (*LMV_rival*)',
            chatModalSummary: 'Resumo: ELO (*elo_dif*) - LMV (*LMV_dif*)',
            chatModalExampleOutput: 'ruisimoes, aqui tens o teu confronto!',
            chatModalExampleOutput2: 'ruisimoes (GD Almargense) - ELO (1500) - LMV (11 601 781)',
            chatModalExampleOutput3: 'fhuryon (Fhury FC) - ELO (1700) - LMV (12 078 083)',
            chatModalExampleOutput4: 'Resumo: ELO (-200) - LMV (-476 302)',
            askBeforeTooltip: 'Pedir confirmação antes de publicar a imagem no painel',
            autorunInactive: 'AutoRun: INACTIVA',
            autorunActive: 'AutoRun: ATIVA',
            autorunStatusTitle: 'Estado do AutoRun',
            automessagePrefix: 'Lembrete do Desafio: ',
            automessageUntil: ' até envio',
            automessageStatusTitle: 'Clicar para ver os managers em falta',
            newVersionAvailable: 'Nova versão disponível',
            clickToUpdate: 'Clique para atualizar',
            autorunUntilExecution: ' até execução',
            automessageInactive: 'Lembrete do Desafio: INACTIVO',
            automessageSending: 'Lembrete do Desafio: a enviar',
            automessageOf: ' a ',
            automessageSent: 'Lembrete do Desafio: ',
            automessageSentCount: ' enviadas',
            automessageFailed: ' (',
            automessageFailedCount: ' falharam)',
            automessageDeferred: 'Lembrete do Desafio: adiado 10 min',
            automessageWaiting: 'Lembrete do Desafio: a aguardar',
            automessageWaitingClash: 'Lembrete do Desafio: à espera do Clash da jornada',
            automessageWaitingFlow: 'Lembrete do Desafio: à espera do fluxo do Clash',
            automessageNoRound: 'Lembrete do Desafio: sem dados do calendário',
            automessageSyncSkipTitle: 'Lembrete do Desafio já enviado',
            automessageSyncSkipBody: 'Outro dispositivo já registou o Lembrete do Desafio desta jornada (LD? = Sim na aba Sync). Não foi enviada nenhuma mensagem deste lado.',
            selfChallengeTitle: 'Lembrete do Desafio',
            selfChallengeBody: 'Ainda não fizeste o teu desafio desta jornada.',
            selfChallengeFedLabel: 'A nossa federação',
            selfChallengeRivalLabel: 'Federação Adversária',
            selfChallengeOpponentLabel: 'Adversário',
            selfChallengeOk: 'OK',
            selfChallengeLater: 'Avisa-me mais tarde',
            selfChallengeLaterHint: 'Avisa-me daqui a',
            selfChallengeHoursUnit: 'horas',
            selfChallengeAnd: 'e',
            selfChallengeMinutesUnit: 'minutos',
            selfChallengeLaterConfirm: 'Avisar',
            selfChallengeNow: 'OK, quero fazer o desafio agora',
            currentVersion: 'Versão atual',
            remoteVersionLabel: 'Nova versão',
            generatingImage: 'A gerar imagem...',
            noGamesFound: 'Nenhum jogo encontrado entre as federações nesta época.',
            imageGenerated: 'Imagem gerada!',
            confirmSendToBoard: 'Quer enviar a imagem para o Painel de mensagens da federação?',
            yes: 'Sim',
            no: 'Não',
            scriptRunningWarning: '⏳ ZOE - Clash Screenshot em execução — não saia da página',
            checkingPermissions: 'A verificar permissões...',
            postingToGuestbook: 'A postar no guestbook...',
            postingToBoard: 'A postar no painel',
            detectingFederations: 'A detetar federações...',
            autoDetectingFederations: '[AUTO] A detetar federações...',
            extractingFederationData: 'A extrair dados da federação...',
            detectingRival: 'A detetar rival na página do Clash...',
            fetchingClashData: 'A buscar dados do Clash...',
            errorNoUsername: 'Erro: Não foi possível detetar o teu username. Inicia sessão no ManagerZone.',
            errorNoFederation: 'Erro: Nenhuma federação encontrada. Contactar o user @ruisimoes',
            boardOpen: 'Aberto',
            boardFederation: 'Membros da Federação',
            boardTeam: 'Membros da 1ª Equipa',
            imagePostedGuestbook: 'Imagem postada no guestbook!',
            imagePostedBoard: 'Imagem postada no painel',
            statusAutoHideIn: 'A fechar em',
            whatsNewTitle: 'Novidades nesta versão ({version})',
            whatsNewTitleVersion: 'Novidades da versão ({version})',
            whatsNewClose: 'Entendi',
            whatsNew1: '**Liga das Federações**\nNome da Divisão Elite finalmente corrigido.\nQuem pertence à Divisão Elite já não vê \"0.1\" nem \"1.1\": agora aparece a divisão correta, \"Elite\".',
            whatsNew2: '**Janela de novidades**\nA partir de agora, sempre que sair uma nova versão do script, aparece esta janela a informar as novidades e melhorias dessa versão.',
            whatsNew3: '**Publicação no Painel**\nPequena melhoria no tempo de execução.',
            whatsNew4: '**Outros pequenos ajustes**\nE melhorias de menor relevância.',
            whatsNew5: '**Aviso do teu próprio desafio**\nQuando o Lembrete do Desafio está ativo e ainda não fizeste o teu desafio, aparece um aviso com o teu adversário. Podes fazer nesse momento o teu desafio, adiar o aviso por algumas horas/minutos ou dispensar com OK.',
            whatsNew6: '**Proteção contra duplicados**\nO Lembrete do Desafio e a Publicação no Painel passam a ter uma proteção reforçada: se outra aba ou outro dispositivo já enviou/publicou esta jornada, este não volta a enviar.',
            whatsNew7: '**Lembrete do Desafio**\nO horário ficou mais rigoroso: o envio só acontece dentro da janela calculada a partir do fim da jornada menos as horas configuradas (24 horas por defeito). Fora dessa janela, o envio fica reagendado para a próxima oportunidade.',
            whatsNew8: '**Imagem com estatísticas**\nO código *image_stats* ainda precisava de ser trabalhado. Neste momento mostra a jornada atual, a federação adversária, o total do ELO, o valor total das equipas de ambas as federações e também a probabilidade de vitória, tudo numa imagem junto da tabela.',
            whatsNew9: '**Sincronização entre dispositivos (aba Sync)**\nO adversário/rival de cada jornada passou a ser recuperado também da aba Sync e da cache local, para o aviso do próprio desafio e o Lembrete mostrarem o confronto certo mesmo quando a página do Clash não está aberta.',
            whatsNew10: '**Mensagem Privada**\nAgora o envio de mensagens privadas é feito em paralelo, enviando mensagens em blocos de 5 em vez de forma sequencial, como acontecia nas versões anteriores. Também foi corrigido o fecho das caixas de mensagens: após o envio, essas caixas são fechadas assim que o script envia as mensagens.\n\nNota: teoricamente, o script ficará mais rápido com estas melhorias, mas não é algo garantido, pois ele também depende da velocidade de outros sites. Se o ManagerZone, o statsxente ou até o host de imagem estiverem lentos, isso também vai afetar a velocidade com que o script demora em determinada tarefa.',
            whatsNew11: '**Publicação no Painel**\nA confirmação da mensagem foi melhorada: dá para ver a pré-visualização completa, editar o texto antes de enviar e guardar como mensagem padrão. Se a mensagem ficar vazia, nada é publicado.',
            whatsNew12: '**Novos valores por defeito**\nSó para quem instala de novo ou ainda não tem configuração guardada: apagar a imagem após 1 mês e Envio Automático 1 hora antes da próxima jornada. Quem já guardou as suas configurações mantém os valores que tinha.',
            whatsNew13: '**Espiar a tática do rival 🕵️**\nNa página do Clash, ao lado do nome destacado do rival aparece um 🕵️. Ao tocar nele, abre o último jogo dele do último confronto que foi desafiado.',
            whatsNew14: '**Rival em destaque**\nO nome do teu rival desta jornada fica agora evidenciado na página do confronto. E quando clicas em “Desafio”, a janela mostra agora uma linha “Rival:” com o nome desse adversário. Cor verde corresponde ao teu rival nessa jornada, outro rival aparece com a cor vermelha.',
            whatsNew15: '**Lembrete do Desafio em segundo plano**\nSe a aba estiver escondida ou sem foco quando chega a hora, a modal já não fica presa: o envio tenta de novo quando voltas à aba, em vez de falhar ou ficar a meio.',
            whatsNew16: '**Nome do rival na janela de desafio**\nQuando clicas em “Desafio”, a janela mostra agora uma linha “Rival:” com o nome do teu adversário desta jornada, com cor de confirmação quando o nome bate certo com o rival atribuído; também funciona no desafio adicional dos membros principais.',
            whatsNewNote: 'NOTA: Se esta versão funcionar de forma anormal ou tiver um pior desempenho do que a anterior, por favor, reporta o erro e volta à versão anterior. Basta entrar nas configurações do script (na página do Clash), em \"Histórico de versões\", e instalar a versão anterior a esta.',
            tagNew: 'Novidade',
            tagImprovement: 'Melhoria',
            chatConfirmTitle: 'Confirmar envio de mensagens',
            chatConfirmMessage: 'Vão ser enviadas mensagens privadas a',
            chatConfirmManagers: 'manager(s):',
            chatConfirmInstruction: 'Desmarca os managers que NÃO devem receber a mensagem.',
            chatConfirmPermission: 'Permites que o ZOE envie estas mensagens agora?',
            chatConfirmCancel: 'Cancelar',
            chatConfirmDefer: 'Adiar 10 minutos',
            chatConfirmSend: 'Enviar',
            chatSending: 'A enviar mensagens...',
            chatSendingManager: 'Enviando para',
            chatSendingComplete: 'Envio completo!',
            chatSendingProgress: 'A enviar mensagem',
            chatSendingOf: ' de ',
            chatSendingTo: ' a ',
            chatSelectManager: 'Seleciona pelo menos um manager para enviar a mensagem.',
            sendResultTitle: 'Resultado do envio',
            sendSuccessMessage: 'Mensagem enviada com sucesso para',
            sendSuccessManagers: 'manager(s):',
            cancelConfirmMessage: 'Ao cancelar, esta janela deixará de aparecer nesta jornada. Tem a certeza?',
            cancelConfirmNo: 'Não',
            cancelConfirmYes: 'Sim',
            managersNotPlayed: 'Managers que ainda não jogaram',
            missingToPlay: 'Faltam jogar',
            missingOf: ' de ',
            missingManagers: 'manager(s):',
            loadingList: 'A carregar lista...',
            deselectManagers: 'Desmarca os managers que NÃO devem receber a mensagem.',
            sendMessageBtn: 'Enviar mensagem',
            mainMember: '(Membro Principal)',
            errorRoundAlreadyGenerated: 'Erro: A tabela da Jornada',
            errorRoundAlreadyGeneratedSuffix: 'já foi gerada'
        },
        en: {
            language: 'English',
            flag: 'gb',
            configClash: 'Config Clash',
            clashType: 'Clash Type',
            elo: 'ELO Score',
            best: 'Best Match',
            offer: 'Sacrifice Teams',
            teamsOffered: 'Teams Offered',
            showUsers: 'Show',
            tableWidth: 'Table Width',
            imgSize: 'Image Size',
            showTeams: 'Show Teams',
            showElo: 'Show ELO',
            showLmv: 'Show LMV',
            showStats: 'Show Statistics',
            guestbookTemplate: 'Guestbook Template',
            imgExpiration: 'Image Expiration (days)',
            askBeforePost: 'Ask before posting',
            imgScale: 'Image Scale',
            autoChineseSwitch: 'Auto-switch Chinese',
            boardType: 'Board Type',
            autoRun: 'AutoRun',
            autoRunBefore: 'Run AutoRun before (hours)',
            autoMessage: 'Challenge Reminder',
            autoMessageBefore: 'Run Challenge Reminder before (hours)',
            autoMessageTemplate: 'Challenge Reminder Template',
            chatToManagers: 'Private Message to Managers',
            chatTemplate: 'Private Message Template',
            language: 'Language',
            save: 'Save',
            cancel: 'Cancel',
            soccer: 'Soccer',
            hockey: 'Hockey',
            federation: 'Federation',
            team: 'Team',
            saveSettings: 'Settings saved!',
            settingsError: 'Error saving settings',
            visibleColumns: 'Visible Columns',
            small: 'Small',
            normal: 'Normal',
            large: 'Large',
            xlarge: 'Very large',
            xxlarge: 'Huge',
            resolution: 'Resolution',
            quality: 'Quality',
            deleteImageAfter: 'Delete image after',
            after1Week: '1 week',
            after2Weeks: '2 weeks',
            after3Weeks: '3 weeks',
            after1Month: '1 month',
            after2Months: '2 months',
            after3Months: '3 months',
            after6Months: '6 months',
            auto: 'Envio Automático',
            run: 'Run',
            hoursBeforeNextRound: 'hours before next round',
            autoMessage: 'Challenge Reminder',
            suggestions: 'Suggestions',
            checkUpdates: 'Check for updates',
            versionHistory: 'Version history',
            sendMessageTo: 'Send to',
            none: 'None',
            open: 'Open',
            federationMembers: 'Federation Members',
            firstTeamMembers: '1st Team Members',
            users: 'Users',
            teams: 'Teams',
            pointsMatches: 'Points/Matches',
            askBefore: 'Ask before?',
            message: 'Board Post',
            chat: 'Private Message',
            noImageWarning: '⚠ No image will be published (missing *image* or *image_stats* in the post)',
            teamsUsers: 'Teams / Users',
            chatTooltip: 'When this option is enabled, after the image is successfully published to the board, each manager in your federation will receive a private message with their own matchup data (1 message per manager per round).',
            guestbookTooltip: 'Publishes the clash image to the federation board. The message follows the configured template.',
            autoRunTooltip: 'Automatically posts to the message board at a scheduled time.',
            autoMessageTooltip: 'Sends an automatic message to federation managers with the scheduling of challenges, at a scheduled time.',
            chineseTooltip: 'Shows "Users" if rival is Chinese',
            selectedCount: 'selected',
            sendSuggestions: 'Send me suggestions',
            imageQuality: 'Generated image quality',
            templateModalTitle: 'Edit Board Post',
            templateModalSave: 'Save',
            templateModalCancel: 'Cancel',
            confirmMessageLabel: 'Confirm Message',
            confirmMessageTooltip: 'Ask for confirmation before publishing the message to the board',
            confirmMessageTitle: 'Confirm message before posting',
            confirmMessageSend: 'Send',
            confirmMessageMakeDefault: 'Make this message the default',
            confirmMessageEmpty: 'The message is empty — nothing was posted.',
            confirmMessagePreview: 'Preview',
            confirmMessagePreviewTitle: 'Message preview',
            confirmMessageTemplateHint: 'Write the message with the variables (*round*, *image_stats*, *url*); Preview shows the final text that will be posted.',
            availableVariables: 'Available variables:',
            variableRound: '*round* - Round number',
            variableSeason: '*season* - Season',
            variableDivision: '*division* - Division',
            variableRival: '*rival* - Rival name',
            variableImage: '*image* - Matchup image',
            variableImageStats: '*image_stats* - Image with statistics',
            variableElo: '*elo* - ELO/LMV block',
            variableMatches: '*matches* - Matchup list',
            varDescRound: 'Round',
            varDescSeason: 'Season',
            varDescDivision: 'Division',
            varDescRival: 'Rival Federation',
            varDescImage: 'Table',
            varDescImageStats: 'Table with Statistics',
			varDescUrl: 'Image URL',
            chatModalTitle: 'Private Message',
            chatModalTest: 'Test',
            chatModalVariables: 'Variables:',
            chatModalUser: '*user* - User name',
            chatModalTeam: '*team* - Team name',
            chatModalElo: '*elo* - ELO',
            chatModalLmv: '*LMV* - LMV',
            chatModalUserRival: '*user_rival* - Rival user name',
            chatModalTeamRival: '*team_rival* - Rival team name',
            chatModalEloRival: '*elo_rival* - Rival ELO',
            chatModalLmvRival: '*LMV_rival* - Rival LMV',
            chatModalEloDif: '*elo_dif* - ELO difference',
            chatModalLmvDif: '*LMV_dif* - LMV difference',
            chatModalExample: 'Example:',
            chatModalOutput: 'Output (for manager ruisimoes):',
            chatModalLimit: 'Only 1 message per round can be sent to each manager.',
            chatModalOurFed: '(our federation)',
            chatModalRivalFed: '(rival federation)',
            chatModalDifBetween: '(difference between the two teams)',
            chatModalRoundEquals: '*round* = Round',
            chatModalSeasonEquals: '*season* = Season',
            chatModalDivisionEquals: '*division* = Division',
            chatModalUserHere: '*user*, here is your matchup!',
            chatModalUserTeam: '*user* (*team*) - ELO (*elo*) - LMV (*LMV*)',
            chatModalUserRivalTeam: '*user_rival* (*team_rival*) - ELO (*elo_rival*) - LMV (*LMV_rival*)',
            chatModalSummary: 'Summary: ELO (*elo_dif*) - LMV (*LMV_dif*)',
            chatModalExampleOutput: 'ruisimoes, here is your matchup!',
            chatModalExampleOutput2: 'ruisimoes (GD Almargense) - ELO (1500) - LMV (11 601 781)',
            chatModalExampleOutput3: 'fhuryon (Fhury FC) - ELO (1700) - LMV (12 078 083)',
            chatModalExampleOutput4: 'Summary: ELO (-200) - LMV (-476 302)',
            askBeforeTooltip: 'Ask for confirmation before publishing the image to the board',
            autorunInactive: 'AutoRun: INACTIVE',
            autorunActive: 'AutoRun: ACTIVE',
            autorunStatusTitle: 'AutoRun Status',
            automessagePrefix: 'Challenge Reminder: ',
            automessageUntil: ' until send',
            automessageStatusTitle: 'Click to see missing managers',
            newVersionAvailable: 'New version available',
            clickToUpdate: 'Click to update',
            autorunUntilExecution: ' until execution',
            automessageInactive: 'Challenge Reminder: INACTIVE',
            automessageSending: 'Challenge Reminder: sending to',
            automessageOf: ' to ',
            automessageSent: 'Challenge Reminder: ',
            automessageSentCount: ' sent',
            automessageFailed: ' (',
            automessageFailedCount: ' failed)',
            automessageDeferred: 'Challenge Reminder: deferred 10 min',
            automessageWaiting: 'Challenge Reminder: waiting',
            automessageWaitingClash: 'Challenge Reminder: waiting for the round clash',
            automessageWaitingFlow: 'Challenge Reminder: waiting for the clash flow',
            automessageNoRound: 'Challenge Reminder: no calendar data',
            automessageSyncSkipTitle: 'Challenge Reminder already sent',
            automessageSyncSkipBody: 'Another device already recorded this round\'s Challenge Reminder (LD? = Yes in the Sync tab). No message was sent from here.',
            selfChallengeTitle: 'Challenge Reminder',
            selfChallengeBody: 'You have not made your challenge for this round yet.',
            selfChallengeFedLabel: 'Our federation',
            selfChallengeRivalLabel: 'Opponent federation',
            selfChallengeOpponentLabel: 'Opponent',
            selfChallengeOk: 'OK',
            selfChallengeLater: 'Remind me later',
            selfChallengeLaterHint: 'Remind me in',
            selfChallengeHoursUnit: 'hours',
            selfChallengeAnd: 'and',
            selfChallengeMinutesUnit: 'minutes',
            selfChallengeLaterConfirm: 'Remind me',
            selfChallengeNow: 'OK, take me to the challenge now',
            currentVersion: 'Current version',
            remoteVersionLabel: 'New version',
            generatingImage: 'Generating image...',
            noGamesFound: 'No games found between federations this season.',
            imageGenerated: 'Image generated!',
            confirmSendToBoard: 'Do you want to send the image to the federation message board?',
            yes: 'Yes',
            no: 'No',
            scriptRunningWarning: '⏳ ZOE - Clash Screenshot running — do not leave the page',
            checkingPermissions: 'Checking permissions...',
            postingToGuestbook: 'Posting to guestbook...',
            postingToBoard: 'Posting to board',
            detectingFederations: 'Detecting federations...',
            autoDetectingFederations: '[AUTO] Detecting federations...',
            extractingFederationData: 'Extracting federation data...',
            detectingRival: 'Detecting rival on Clash page...',
            fetchingClashData: 'Fetching Clash data...',
            errorNoUsername: 'Error: Could not detect your username. Log in to ManagerZone.',
            errorNoFederation: 'Error: No federation found. Contact user @ruisimoes',
            boardOpen: 'Open',
            boardFederation: 'Federation Members',
            boardTeam: 'First Team Members',
            imagePostedGuestbook: 'Image posted to guestbook!',
            imagePostedBoard: 'Image posted to board',
            statusAutoHideIn: 'Closing in',
            whatsNewTitle: 'What\'s new in this version ({version})',
            whatsNewTitleVersion: 'What\'s new in version ({version})',
            whatsNewClose: 'Got it',
            whatsNew1: '**Federation League**\nElite Division name finally fixed.\nElite members no longer see \"0.1\" or \"1.1\": the division now shows correctly as \"Elite\".',
            whatsNew2: '**What\'s new window**\nFrom now on, whenever a new version of the script is released, this window shows its new features and improvements.',
            whatsNew3: '**Board Post**\nSmall improvement in execution time.',
            whatsNew4: '**Other small tweaks**\nAnd improvements of minor relevance.',
            whatsNew5: '**Your own challenge reminder**\nWhen the Challenge Reminder is active and you have not made your challenge yet, a warning shows your opponent. You can make your challenge right then, defer the warning by a few hours/minutes, or dismiss it with OK.',
            whatsNew6: '**Duplicate protection**\nThe Challenge Reminder and the Board Post now have stronger protection: if another tab or device already sent/posted this round, this one will not send again.',
            whatsNew7: '**Challenge Reminder**\nScheduling is now stricter: sending only happens inside the window calculated from the end of the round minus the configured hours (24 hours by default). Outside that window, sending is rescheduled to the next opportunity.',
            whatsNew8: '**Image with statistics**\nThe *image_stats* code still needed work. It now shows the current round, the rival federation, the total ELO, the total value of both federations\' teams and also the win probability, all in one image next to the table.',
            whatsNew9: '**Sync between devices (Sync tab)**\nEach round opponent/rival is now also recovered from the Sync tab and the local cache, so the self-challenge warning and the Reminder show the right matchup even when the Clash page is not open.',
            whatsNew10: '**Private Message**\nPrivate messages are now sent in parallel, in blocks of 5, instead of sequentially, as in previous versions. The closing of the message boxes was also fixed: after sending, those boxes are closed as soon as the script sends the messages.\n\nNote: in theory, the script should be faster with these improvements, but that is not guaranteed, as it also depends on the speed of other sites. If ManagerZone, statsxente or even the image host are slow, that will also affect how long the script takes on a given task.',
            whatsNew11: '**Board Post**\nMessage confirmation was improved: you can see the full preview, edit the text before sending and save it as the default message. If the message is empty, nothing is posted.',
            whatsNew12: '**New default values**\nOnly for fresh installs or users with no saved configuration: delete the image after 1 month and Automatic Sending 1 hour before the next round. Users who already saved their settings keep their values.',
            whatsNew13: '**Spy on the rival\'s tactic 🕵️**\nOn the Clash page, a 🕵️ appears next to your highlighted rival name. Tap it and his last match from the last clash he was challenged in opens.',
            whatsNew14: '**Highlighted rival**\nYour rival name for this round is now highlighted on the matchup page. And when you click “Challenge”, the window now shows a “Rival:” line with that opponent\'s name. Green means that is your rival this round; another rival shows in red.',
            whatsNew15: '**Challenge Reminder in the background**\nIf the tab is hidden or unfocused when the time comes, the modal no longer gets stuck: sending is retried when you return to the tab, instead of failing or staying halfway.',
            whatsNew16: '**Rival name in the challenge window**\nWhen you click “Challenge”, the window now shows a “Rival:” line with your opponent name for this round, with a confirmation colour when the name matches the assigned rival; it also works in the additional challenge for main members.',
            whatsNewNote: 'NOTE: If this version behaves abnormally or performs worse than the previous one, please report the error and go back to the previous version. Just open the script settings (on the Clash page), under \"Version history\", and install the version before this one.',
            tagNew: 'New',
            tagImprovement: 'Improvement',
            chatConfirmTitle: 'Confirm message sending',
            chatConfirmMessage: 'Private messages will be sent to',
            chatConfirmManagers: 'manager(s):',
            chatConfirmInstruction: 'Uncheck managers who should NOT receive the message.',
            chatConfirmPermission: 'Do you allow ZOE to send these messages now?',
            chatConfirmCancel: 'Cancel',
            chatConfirmDefer: 'Defer 10 minutes',
            chatConfirmSend: 'Send',
            chatSending: 'Sending messages...',
            chatSendingManager: 'Sending to',
            chatSendingComplete: 'Sending complete!',
            chatSendingProgress: 'Sending message',
            chatSendingOf: ' of ',
            chatSendingTo: ' to ',
            chatSelectManager: 'Select at least one manager to send the message.',
            sendResultTitle: 'Send Result',
            sendSuccessMessage: 'Message sent successfully to',
            sendSuccessManagers: 'manager(s):',
            cancelConfirmMessage: 'By canceling, this window will not appear again this round. Are you sure?',
            cancelConfirmNo: 'No',
            cancelConfirmYes: 'Yes',
            managersNotPlayed: 'Managers who have not played yet',
            missingToPlay: 'Missing',
            missingOf: ' of ',
            missingManagers: 'manager(s):',
            loadingList: 'Loading list...',
            deselectManagers: 'Uncheck managers who should NOT receive the message.',
            sendMessageBtn: 'Send message',
            mainMember: '(Key Member)',
            errorRoundAlreadyGenerated: 'Error: Round table',
            errorRoundAlreadyGeneratedSuffix: 'already generated'
        },
        es: {
            language: 'Español',
            flag: 'es',
            configClash: 'Config Clash',
            clashType: 'Tipo de Clash',
            elo: 'Puntuación ELO',
            best: 'Mejor Combinación',
            offer: 'Sacrificar Equipos',
            teamsOffered: 'Equipos Ofrecidos',
            showUsers: 'Mostrar',
            tableWidth: 'Ancho de Tabla',
            imgSize: 'Tamaño de Imagen',
            showTeams: 'Mostrar Equipos',
            showElo: 'Mostrar ELO',
            showLmv: 'Mostrar LMV',
            showStats: 'Mostrar Estadísticas',
            guestbookTemplate: 'Template de Guestbook',
            imgExpiration: 'Expiración de Imagen (días)',
            askBeforePost: 'Preguntar antes de publicar',
            imgScale: 'Escala de Imagen',
            autoChineseSwitch: 'Auto-switch chino',
            boardType: 'Tipo de Board',
            autoRun: 'AutoRun',
            autoRunBefore: 'Ejecutar AutoRun antes (horas)',
            autoMessage: 'Recordatorio del Desafío',
            autoMessageBefore: 'Ejecutar Recordatorio del Desafío antes (horas)',
            autoMessageTemplate: 'Template de Recordatorio del Desafío',
            chatToManagers: 'Mensaje Privado a Managers',
            chatTemplate: 'Template de Mensaje Privado',
            language: 'Idioma',
            save: 'Guardar',
            cancel: 'Cancelar',
            soccer: 'Fútbol',
            hockey: 'Hockey',
            federation: 'Federación',
            team: 'Equipo',
            saveSettings: '¡Configuración guardada!',
            settingsError: 'Error al guardar configuración',
            visibleColumns: 'Columnas visibles',
            small: 'Pequeña',
            normal: 'Normal',
            large: 'Grande',
            xlarge: 'Muy grande',
            xxlarge: 'Enorme',
            resolution: 'Resolución',
            quality: 'Calidad',
            deleteImageAfter: 'Borrar imagen después de',
            after1Week: '1 semana',
            after2Weeks: '2 semanas',
            after3Weeks: '3 semanas',
            after1Month: '1 mes',
            after2Months: '2 meses',
            after3Months: '3 meses',
            after6Months: '6 meses',
            auto: 'Envio Automático',
            run: 'Ejecutar',
            hoursBeforeNextRound: 'horas antes de la próxima jornada',
            autoMessage: 'Recordatorio del Desafío',
            suggestions: 'Sugerencias',
            checkUpdates: 'Verificar actualizaciones',
            versionHistory: 'Historial de versiones',
            sendMessageTo: 'Enviar a:',
            none: 'Ninguna',
            open: 'Abierto',
            federationMembers: 'Miembros de la Federación',
            firstTeamMembers: 'Miembros del 1er Equipo',
            users: 'Usuarios',
            teams: 'Equipos',
            pointsMatches: 'Puntos/Partidos',
            askBefore: 'Preguntar antes?',
            message: 'Publicación en el Panel',
            chat: 'Mensaje Privado',
            noImageWarning: '⚠ No se publicará ninguna imagen (falta *image* o *image_stats* en la publicación)',
            teamsUsers: 'Equipos / Usuarios',
            chatTooltip: 'Al activar esta opción, cuando la imagen se publique con éxito en el panel, cada manager de su federación recibirá un mensaje privado con los datos de su propio enfrentamiento (1 mensaje por manager por jornada).',
            guestbookTooltip: 'Publica la imagen del clash en el panel de la federación. El mensaje sigue la plantilla configurada.',
            autoRunTooltip: 'Publica automáticamente en el panel de mensagens a una hora programada.',
            autoMessageTooltip: 'Envía un mensaje automático a los managers de la federación con el calendario de desafíos, a una hora programada.',
            chineseTooltip: 'Muestra "Usuarios" si el rival es chino',
            selectedCount: 'seleccionadas',
            sendSuggestions: 'Envíame sugerencias',
            imageQuality: 'Calidad de la imagen generada',
            templateModalTitle: 'Editar Publicación en el Panel',
            templateModalSave: 'Guardar',
            templateModalCancel: 'Cancelar',
            confirmMessageLabel: 'Confirmar Mensaje',
            confirmMessageTooltip: 'Pedir confirmación antes de publicar el mensaje en el panel',
            confirmMessageTitle: 'Confirmar mensaje antes de publicar',
            confirmMessageSend: 'Enviar',
            confirmMessageMakeDefault: 'Hacer este mensaje el predeterminado',
            confirmMessageEmpty: 'El mensaje está vacío — no se publicó nada.',
            confirmMessagePreview: 'Previsualización',
            confirmMessagePreviewTitle: 'Vista previa del mensaje',
            confirmMessageTemplateHint: 'Escribe el mensaje con las variables (*round*, *image_stats*, *url*); la Previsualización muestra el texto final que se publicará.',
            availableVariables: 'Variables disponibles:',
            variableRound: '*round* - Número de jornada',
            variableSeason: '*season* - Temporada',
            variableDivision: '*division* - División',
            variableRival: '*rival* - Nombre del rival',
            variableImage: '*image* - Imagen del enfrentamiento',
            variableImageStats: '*image_stats* - Imagen con estadísticas',
            variableElo: '*elo* - Bloque ELO/LMV',
            variableMatches: '*matches* - Lista de enfrentamientos',
            varDescRound: 'Jornada',
            varDescSeason: 'Temporada',
            varDescDivision: 'División',
            varDescRival: 'Federación Rival',
            varDescImage: 'Tabla',
            varDescImageStats: 'Tabla con Estadísticas',
			varDescUrl: 'Dirección de la imagen',
            chatModalTitle: 'Mensaje Privado',
            chatModalTest: 'Prueba',
            chatModalVariables: 'Variables:',
            chatModalUser: '*user* - Nombre de usuario',
            chatModalTeam: '*team* - Nombre de equipo',
            chatModalElo: '*elo* - ELO',
            chatModalLmv: '*LMV* - LMV',
            chatModalUserRival: '*user_rival* - Nombre de usuario rival',
            chatModalTeamRival: '*team_rival* - Nombre de equipo rival',
            chatModalEloRival: '*elo_rival* - ELO rival',
            chatModalLmvRival: '*LMV_rival* - LMV rival',
            chatModalEloDif: '*elo_dif* - Diferencia de ELO',
            chatModalLmvDif: '*LMV_dif* - Diferencia de LMV',
            chatModalExample: 'Ejemplo:',
            chatModalOutput: 'Output (para el manager ruisimoes):',
            chatModalLimit: 'Solo se puede enviar 1 mensaje por jornada a cada manager.',
            chatModalOurFed: '(nuestra federación)',
            chatModalRivalFed: '(federación rival)',
            chatModalDifBetween: '(diferencia entre los dos equipos)',
            chatModalRoundEquals: '*round* = Jornada',
            chatModalSeasonEquals: '*season* = Temporada',
            chatModalDivisionEquals: '*division* = División',
            chatModalUserHere: '*user*, aquí tienes tu enfrentamiento!',
            chatModalUserTeam: '*user* (*team*) - ELO (*elo*) - LMV (*LMV*)',
            chatModalUserRivalTeam: '*user_rival* (*team_rival*) - ELO (*elo_rival*) - LMV (*LMV_rival*)',
            chatModalSummary: 'Resumen: ELO (*elo_dif*) - LMV (*LMV_dif*)',
            chatModalExampleOutput: 'ruisimoes, aquí tienes tu enfrentamiento!',
            chatModalExampleOutput2: 'ruisimoes (GD Almargense) - ELO (1500) - LMV (11 601 781)',
            chatModalExampleOutput3: 'fhuryon (Fhury FC) - ELO (1700) - LMV (12 078 083)',
            chatModalExampleOutput4: 'Resumen: ELO (-200) - LMV (-476 302)',
            askBeforeTooltip: 'Pedir confirmación antes de publicar la imagen en el panel',
            autorunInactive: 'AutoRun: INACTIVO',
            autorunActive: 'AutoRun: ACTIVO',
            autorunStatusTitle: 'Estado del AutoRun',
            automessagePrefix: 'Recordatorio del Desafío: ',
            automessageUntil: ' hasta envío',
            automessageStatusTitle: 'Click para ver los managers faltantes',
            newVersionAvailable: 'Nueva versión disponible',
            clickToUpdate: 'Click para actualizar',
            autorunUntilExecution: ' hasta ejecución',
            automessageInactive: 'Recordatorio del Desafío: INACTIVO',
            automessageSending: 'Recordatorio del Desafío: enviando a',
            automessageOf: ' a ',
            automessageSent: 'Recordatorio del Desafío: ',
            automessageSentCount: ' enviadas',
            automessageFailed: ' (',
            automessageFailedCount: ' fallaron)',
            automessageDeferred: 'Recordatorio del Desafío: aplazado 10 min',
            automessageWaiting: 'Recordatorio del Desafío: esperando',
            automessageWaitingClash: 'Recordatorio del Desafío: esperando el Clash de la jornada',
            automessageWaitingFlow: 'Recordatorio del Desafío: esperando el flujo del Clash',
            automessageNoRound: 'Recordatorio del Desafío: sin datos del calendario',
            automessageSyncSkipTitle: 'Recordatorio del Desafío ya enviado',
            automessageSyncSkipBody: 'Otro dispositivo ya registró el Recordatorio del Desafío de esta jornada (LD? = Sí en la pestaña Sync). No se ha enviado ningún mensaje desde aquí.',
            selfChallengeTitle: 'Recordatorio del Desafío',
            selfChallengeBody: 'Todavía no has hecho tu desafío de esta jornada.',
            selfChallengeFedLabel: 'Nuestra federación',
            selfChallengeRivalLabel: 'Federación rival',
            selfChallengeOpponentLabel: 'Adversario',
            selfChallengeOk: 'OK',
            selfChallengeLater: 'Avísame más tarde',
            selfChallengeLaterHint: 'Avísame dentro de',
            selfChallengeHoursUnit: 'horas',
            selfChallengeAnd: 'y',
            selfChallengeMinutesUnit: 'minutos',
            selfChallengeLaterConfirm: 'Avisar',
            selfChallengeNow: 'OK, quiero hacer el desafío ahora',
            currentVersion: 'Versión actual',
            remoteVersionLabel: 'Nueva versión',
            generatingImage: 'Generando imagen...',
            noGamesFound: 'No se encontraron juegos entre las federaciones esta temporada.',
            imageGenerated: '¡Imagen generada!',
            confirmSendToBoard: '¿Quieres enviar la imagen al panel de mensajes de la federación?',
            yes: 'Sí',
            no: 'No',
            scriptRunningWarning: '⏳ ZOE - Clash Screenshot ejecutándose — no salgas de la página',
            checkingPermissions: 'Verificando permisos...',
            postingToGuestbook: 'Publicando en guestbook...',
            postingToBoard: 'Publicando en panel',
            detectingFederations: 'Detectando federaciones...',
            autoDetectingFederations: '[AUTO] Detectando federaciones...',
            extractingFederationData: 'Extrayendo datos de federación...',
            detectingRival: 'Detectando rival en página Clash...',
            fetchingClashData: 'Obteniendo datos Clash...',
            errorNoUsername: 'Error: No se pudo detectar tu username. Inicia sesión en ManagerZone.',
            errorNoFederation: 'Error: No se encontró federación. Contactar al usuario @ruisimoes',
            boardOpen: 'Abierto',
            boardFederation: 'Miembros de Federación',
            boardTeam: 'Miembros del 1er Equipo',
            imagePostedGuestbook: '¡Imagen publicada en guestbook!',
            imagePostedBoard: '¡Imagen publicada en panel',
            statusAutoHideIn: 'Cerrando en',
            whatsNewTitle: 'Novedades en esta versión ({version})',
            whatsNewTitleVersion: 'Novedades de la versión ({version})',
            whatsNewClose: 'Entendido',
            whatsNew1: '**Liga de Federaciones**\nNombre de la División Elite por fin corregido.\nQuien está en la División Elite ya no ve \"0.1\" ni \"1.1\": ahora aparece la división correcta, \"Elite\".',
            whatsNew2: '**Ventana de novedades**\nA partir de ahora, cada vez que salga una nueva versión del script, aparecerá esta ventana con las novedades y mejoras de esa versión.',
            whatsNew3: '**Publicación en el Panel**\nPequeña mejora en el tiempo de ejecución.',
            whatsNew4: '**Otros pequeños ajustes**\nY mejoras de menor relevancia.',
            whatsNew5: '**Aviso de tu propio desafío**\nCuando el Recordatorio del Desafío está activo y todavía no has hecho tu desafío, aparece un aviso con tu adversario. Puedes hacer tu desafío en ese momento, posponer el aviso por algunas horas/minutos o descartarlo con OK.',
            whatsNew6: '**Protección contra duplicados**\nEl Recordatorio del Desafío y la Publicación en el Panel tienen ahora una protección reforzada: si otra pestaña u otro dispositivo ya envió/publicó esta jornada, este no volverá a enviar.',
            whatsNew7: '**Recordatorio del Desafío**\nEl horario es ahora más estricto: el envío solo ocurre dentro de la ventana calculada desde el final de la jornada menos las horas configuradas (24 horas por defecto). Fuera de esa ventana, el envío se reprograma para la próxima oportunidad.',
            whatsNew8: '**Imagen con estadísticas**\nEl código *image_stats* todavía necesitaba trabajo. Ahora muestra la jornada actual, la federación rival, el ELO total, el valor total de los equipos de ambas federaciones y también la probabilidad de victoria, todo en una imagen junto a la tabla.',
            whatsNew9: '**Sincronización entre dispositivos (pestaña Sync)**\nEl adversario/rival de cada jornada también se recupera ahora de la pestaña Sync y de la caché local, para que el aviso del propio desafío y el Recordatorio muestren el enfrentamiento correcto aunque la página del Clash no esté abierta.',
            whatsNew10: '**Mensaje Privado**\nAhora el envío de mensajes privados se hace en paralelo, enviando mensajes en bloques de 5 en lugar de forma secuencial, como ocurría en versiones anteriores. También se corrigió el cierre de las cajas de mensajes: tras el envío, esas cajas se cierran en cuanto el script envía los mensajes.\n\nNota: en teoría, el script será más rápido con estas mejoras, pero no es algo garantizado, ya que también depende de la velocidad de otros sitios. Si ManagerZone, statsxente o incluso el host de imágenes están lentos, eso también afectará al tiempo que el script tarda en una tarea determinada.',
            whatsNew11: '**Publicación en el Panel**\nLa confirmación del mensaje mejoró: se puede ver la vista previa completa, editar el texto antes de enviar y guardarlo como mensaje predeterminado. Si el mensaje queda vacío, no se publica nada.',
            whatsNew12: '**Nuevos valores por defecto**\nSolo para instalaciones nuevas o usuarios sin configuración guardada: borrar la imagen después de 1 mes y Envío Automático 1 hora antes de la próxima jornada. Quien ya guardó su configuración mantiene sus valores.',
            whatsNew13: '**Espiar la táctica del rival 🕵️**\nEn la página del Clash, junto al nombre destacado de tu rival aparece un 🕵️. Al tocarlo, se abre su último partido del último enfrentamiento disputado.',
            whatsNew14: '**Rival destacado**\nEl nombre de tu rival de esta jornada queda ahora destacado en la página del enfrentamiento. Y cuando haces clic en “Desafío”, la ventana muestra ahora una línea “Rival:” con el nombre de ese adversario. El color verde corresponde a tu rival en esa jornada; otro rival aparece en rojo.',
            whatsNew15: '**Recordatorio del Desafío en segundo plano**\nSi la pestaña está oculta o sin foco cuando llega la hora, la ventana ya no se queda bloqueada: el envío se reintenta al volver a la pestaña, en vez de fallar o quedarse a medias.',
            whatsNew16: '**Nombre del rival en la ventana de desafío**\nAl hacer clic en “Desafío”, la ventana ahora muestra una línea “Rival:” con el nombre de tu adversario de esta jornada, con color de confirmación cuando el nombre coincide con el rival asignado; también funciona en el desafío adicional de miembros principales.',
            whatsNewNote: 'NOTA: Si esta versión funciona de forma anómala o tiene un peor rendimiento que la anterior, informa del error y vuelve a la versión anterior. Basta con abrir la configuración del script (en la página del Clash), en \"Historial de versiones\", e instalar la versión anterior a esta.',
            tagNew: 'Novedad',
            tagImprovement: 'Mejora',
            chatConfirmTitle: 'Confirmar envio de mensagens',
            chatConfirmMessage: 'Vão ser enviadas mensagens privadas a',
            chatConfirmManagers: 'manager(s):',
            chatConfirmInstruction: 'Desmarca os managers que NÃO devem receber a mensagem.',
            chatConfirmPermission: 'Permites que o ZOE envie estas mensagens agora?',
            chatConfirmCancel: 'Cancelar',
            chatConfirmDefer: 'Adiar 10 minutos',
            chatConfirmSend: 'Enviar',
            chatSending: 'Enviando mensajes...',
            chatSendingManager: 'Enviando a',
            chatSendingComplete: '¡Envío completo!',
            chatSendingProgress: 'Enviando mensaje',
            chatSendingOf: ' de ',
            chatSendingTo: ' a ',
            chatSelectManager: 'Selecciona al menos un manager para enviar el mensaje.',
            sendResultTitle: 'Resultado del envío',
            sendSuccessMessage: 'Mensaje enviado con éxito a',
            sendSuccessManagers: 'manager(s):',
            cancelConfirmMessage: 'Al cancelar, esta ventana dejará de aparecer en esta jornada. ¿Estás seguro?',
            cancelConfirmNo: 'No',
            cancelConfirmYes: 'Sí',
            managersNotPlayed: 'Managers que aún no han jugado',
            missingToPlay: 'Faltan jugar',
            missingOf: ' de ',
            missingManagers: 'manager(s):',
            loadingList: 'Cargando lista...',
            deselectManagers: 'Desmarca los managers que NO deben recibir el mensaje.',
            sendMessageBtn: 'Enviar mensaje',
            mainMember: '(Miembro Clave)',
            errorRoundAlreadyGenerated: 'Error: La tabla de la Jornada',
            errorRoundAlreadyGeneratedSuffix: 'ya fue generada'
        }
    };

    function detectLanguage() {
        // Tentar detectar idioma da página ManagerZone
        const html = document.documentElement.innerHTML;

        // Procurar pela bandeira de idioma no HTML
        const flagMatch = html.match(/flags\/16\/([a-z]{2})\.png/);
        if (flagMatch) {
            const langCode = flagMatch[1];
            if (TRANSLATIONS[langCode]) return langCode;
        }

        // Tentar detectar pelo atributo lang
        const langAttr = document.documentElement.lang;
        if (langAttr) {
            const langCode = langAttr.substring(0, 2);
            if (TRANSLATIONS[langCode]) return langCode;
        }

        // Fallback para português
        return 'pt';
    }

    function getLanguage() {
        const saved = GM_getValue(LANGUAGE_KEY, null);
        if (saved && TRANSLATIONS[saved]) return saved;
        const detected = detectLanguage();
        GM_setValue(LANGUAGE_KEY, detected);
        return detected;
    }

    function setLanguage(lang) {
        if (TRANSLATIONS[lang]) {
            GM_setValue(LANGUAGE_KEY, lang);
            return true;
        }
        return false;
    }

    function t(key) {
        const lang = getLanguage();
        return TRANSLATIONS[lang][key] || TRANSLATIONS.pt[key] || key;
    }

    function translateSettingsPanel(sport) {
        const panel = document.getElementById('zoe-clash-settings');
        if (!panel) return;

        const s = getClashSettings(sport);

        // Traduções específicas por elemento ID - usar textContent em vez de replace
        const elementTranslations = {
            'zoe-cfg-cols-wrap': function(el) {
                const label = el.querySelector('div[style*="font-weight:bold"]');
                if (label) label.textContent = t('visibleColumns');
            },
            'zoe-cfg-ask-label': function(el) {
                // Reconstruir o label completamente
                const checkbox = el.querySelector('input');
                const checked = checkbox ? checkbox.checked : false;
                el.innerHTML = `<input type="checkbox" id="zoe-cfg-askBeforePost"${checked ? ' checked' : ''} style="cursor:pointer"> ${t('askBefore')}`;
            },
            'zoe-cfg-guestbook-label': function(el) {
                el.textContent = t('message');
            },
            'zoe-cfg-chat-label': function(el) {
                // Reconstruir o label completamente
                const checkbox = el.querySelector('input');
                const checked = checkbox ? checkbox.checked : false;
                el.innerHTML = `${t('chat')}<input type="checkbox" id="zoe-cfg-chatToManagers"${checked ? ' checked' : ''} style="cursor:pointer;width:16px;height:16px;flex-shrink:0">`;
            },
            'zoe-cfg-autoMsg-label': function(el) {
                el.textContent = t('autoMessage');
            },
            'zoe-cfg-sugestao-link': function(el) {
                el.textContent = t('suggestions');
            },
            'zoe-clash-cfg-save': function(el) {
                el.textContent = t('save');
            },
            'zoe-cfg-quality-label': function(el) {
                el.textContent = t('quality');
            }
        };

        // Aplicar traduções por elemento
        Object.keys(elementTranslations).forEach(id => {
            const el = panel.querySelector('#' + id);
            if (el) elementTranslations[id](el);
        });

        // Atualizar textos específicos por ID ou seletores mais precisos
        const specificTranslations = [
            { id: 'zoe-cfg-tableWidth', parentLabel: true, translation: t('tableWidth') },
            { id: 'zoe-cfg-imgSize', parentLabel: true, translation: t('resolution') },
            { id: 'zoe-cfg-imgExpiration', parentLabel: true, translation: t('deleteImageAfter') },
            { id: 'zoe-cfg-clashType', parentLabel: true, translation: t('clashType') },
            { id: 'zoe-cfg-teamsOffered', parentLabel: true, translation: t('teamsOffered') },
            { id: 'zoe-cfg-showUsers', parentLabel: true, translation: t('showUsers') }
        ];

        specificTranslations.forEach(item => {
            const select = panel.querySelector('#' + item.id);
            if (select && item.parentLabel) {
                const label = select.parentElement.querySelector('div[style*="font-weight:bold"]');
                if (label) label.textContent = item.translation;
            }
        });

        // Atualizar textos "Envio Automático" e relacionados
        const autoLabels = panel.querySelectorAll('span[style*="font-weight:bold;color:#ccc"]');
        autoLabels.forEach(el => {
            const currentText = el.textContent.trim();
            if (currentText === 'Auto?' || currentText === '¿Auto?' || currentText === 'Envio Automático' || currentText === 'Envío Automático') {
                el.textContent = t('auto');
            }
        });

        // Atualizar textos "Executar" e "horas antes"
        const smallLabels = panel.querySelectorAll('span[style*="font-size:11px;color:#888"]');
        smallLabels.forEach(el => {
            const currentText = el.textContent.trim();
            if (currentText === 'Executar' || currentText === 'Run') {
                el.textContent = t('run');
            } else if (currentText.includes('horas antes') || currentText.includes('hours before')) {
                el.textContent = t('hoursBeforeNextRound');
            }
        });

        // Atualizar "Enviar para:"
        const sendToLabels = panel.querySelectorAll('span[style*="font-size:11px;color:#ccc"]');
        sendToLabels.forEach(el => {
            const currentText = el.textContent.trim();
            if (currentText === 'Enviar para:' || currentText === 'Send to:' || currentText === 'Send to::' || currentText === 'Enviar a:') {
                el.textContent = t('sendMessageTo') + ':';
            }
        });

        // Atualizar título
        const titleEl = panel.querySelector('b');
        if (titleEl) {
            const sportLabel = sport === 'soccer' ? t('soccer') : t('hockey');
            titleEl.textContent = t('configClash') + ' ' + sportLabel;
        }

        // Atualizar opções do clash type
        const clashTypeSelect = panel.querySelector('#zoe-cfg-clashType');
        if (clashTypeSelect) {
            const options = [
                { value: 'elo', label: t('elo') },
                { value: 'best', label: t('best') },
                { value: 'offer', label: t('offer') }
            ];
            clashTypeSelect.innerHTML = options.map(o =>
                `<option value="${o.value}" ${s.clashType === o.value ? 'selected' : ''}>${o.label}</option>`
            ).join('');
        }

        // Atualizar opções de tamanho de imagem
        const imgSizeSelect = panel.querySelector('#zoe-cfg-imgSize');
        if (imgSizeSelect) {
            const options = [
                { value: 'small', label: t('small') },
                { value: 'normal', label: t('normal') },
                { value: 'large', label: t('large') },
                { value: 'xlarge', label: t('xlarge') },
                { value: 'xxlarge', label: t('xxlarge') }
            ];
            imgSizeSelect.innerHTML = options.map(o =>
                `<option value="${o.value}" ${s.imgSize === o.value ? 'selected' : ''}>${o.label}</option>`
            ).join('');
        }

        // Atualizar opções de expiração
        const expSelect = panel.querySelector('#zoe-cfg-imgExpiration');
        if (expSelect) {
            const expOptions = [
                { value: 604800, label: t('after1Week') },
                { value: 1209600, label: t('after2Weeks') },
                { value: 1814400, label: t('after3Weeks') },
                { value: 2592000, label: t('after1Month') },
                { value: 5184000, label: t('after2Months') },
                { value: 7776000, label: t('after3Months') },
                { value: 15552000, label: t('after6Months') }
            ];
            expSelect.innerHTML = expOptions.map(o =>
                `<option value="${o.value}" ${s.imgExpiration === o.value ? 'selected' : ''}>${o.label}</option>`
            ).join('');
        }

        // Atualizar opções do board type
        const boardTypeSelect = panel.querySelector('#zoe-cfg-boardType');
        if (boardTypeSelect) {
            const boardOptions = [
                { value: 'none', label: t('none') },
                { value: 'open', label: t('open') },
                { value: 'federation', label: t('federationMembers') },
                { value: 'team', label: t('firstTeamMembers') }
            ];
            boardTypeSelect.innerHTML = boardOptions.map(o =>
                `<option value="${o.value}" ${s.boardType === o.value ? 'selected' : ''}>${o.label}</option>`
            ).join('');
        }

        // Atualizar colunas visíveis
        const colLabels = panel.querySelectorAll('.zoe-cfg-col-cb');
        const colTranslations = {
            'showTeams': t('teamsUsers'),
            'showElo': t('showElo'),
            'showLmv': t('showLmv'),
            'showStats': t('pointsMatches')
        };
        colLabels.forEach(cb => {
            const key = cb.value;
            if (colTranslations[key]) {
                const label = cb.parentElement;
                label.innerHTML = `<input type="checkbox" class="zoe-cfg-col-cb" value="${key}" ${cb.checked ? 'checked' : ''} style="margin-right:6px">${colTranslations[key]}`;
            }
        });

        // Atualizar contador de colunas
        const colsTrigger = panel.querySelector('#zoe-cfg-cols-trigger');
        const colsCbs = panel.querySelectorAll('.zoe-cfg-col-cb');
        if (colsTrigger && colsCbs.length > 0) {
            const n = panel.querySelectorAll('.zoe-cfg-col-cb:checked').length;
            colsTrigger.textContent = n + ' de ' + colsCbs.length + ' ' + t('selectedCount');
        }

        // Atualizar aviso de imagem
        const warnEl = panel.querySelector('#zoe-cfg-no-image-warn');
        if (warnEl) {
            warnEl.textContent = t('noImageWarning');
        }

        // Atualizar opções show users
        const showUsersSelect = panel.querySelector('#zoe-cfg-showUsers');
        if (showUsersSelect) {
            const options = [
                { value: 'false', label: t('teams') },
                { value: 'true', label: t('users') }
            ];
            showUsersSelect.innerHTML = options.map(o =>
                `<option value="${o.value}" ${s.showUsers === (o.value === 'true') ? 'selected' : ''}>${o.label}</option>`
            ).join('');
        }

        // Atualizar tooltip do chat
        const chatTooltip = panel.querySelector('#zoe-cfg-chat-tooltip');
        if (chatTooltip) {
            chatTooltip.textContent = t('chatTooltip');
        }
    }

    // --- Update Checker ---
    // Versão lida diretamente do cabeçalho @version (só é preciso alterar aí)
    const SCRIPT_VERSION = (typeof GM_info !== 'undefined' && GM_info.script && GM_info.script.version)
        ? String(GM_info.script.version)
        : 'desconhecida';
    // "Novidades nesta versão": só quando esta versão ainda não foi vista.
    const ZOE_SHOW_WHATS_NEW = (function() {
        try { return GM_getValue(WELCOME_SEEN_KEY, '') !== SCRIPT_VERSION; } catch(e) { return false; }
    })();
    const SCRIPT_ID = '588299';
    const UPDATE_CHECK_KEY = 'zoe_last_update_check';
    const UPDATE_CHECK_VERSION_KEY = 'zoe_last_update_check_version';
    const UPDATE_SNOOZE_KEY = 'zoe_update_snooze_until';
    const UPDATE_SNOOZE_MS = 7 * 24 * 60 * 60 * 1000; // 1 semana
    const GITHUB_RAW_URL = 'https://raw.githubusercontent.com/19rui90/zoe_clash.user/main/zoe_clash.user.js'; // <-- URL raw do teu .user.js no GitHub
    const GITHUB_REPO = '19rui90/zoe_clash.user';

    function compareVersions(installed, latest) {
        const a = String(installed).split('.').map(n => parseInt(n, 10) || 0);
        const b = String(latest).split('.').map(n => parseInt(n, 10) || 0);
        const len = Math.max(a.length, b.length);
        for (let i = 0; i < len; i++) {
            const x = a[i] || 0, y = b[i] || 0;
            if (x < y) return -1;
            if (x > y) return 1;
        }
        return 0;
    }

    async function checkForUpdates(manual = false) {
        try {
            if (location.hostname !== 'www.managerzone.com') return;
            const lastCheck = GM_getValue(UPDATE_CHECK_KEY, 0);
            const lastCheckVersion = GM_getValue(UPDATE_CHECK_VERSION_KEY, '');
            const now = Date.now();
            if (!manual && now - lastCheck < 10000 && lastCheckVersion === SCRIPT_VERSION) {
                return;
            }

            console.log('ZOE Update: a verificar atualizações...' + (manual ? ' (manual)' : ''));
            let remoteVersion = null;

            // GitHub raw: ler a @version (fonte sem bloqueio ouo.io/CORS)
            try {
                if (!GITHUB_RAW_URL) {
                    console.log('ZOE Update: GITHUB_RAW_URL não definido — a usar só a atualização nativa do Tampermonkey');
                } else {
                    const rawUrl = GITHUB_RAW_URL + (GITHUB_RAW_URL.indexOf('?') >= 0 ? '&' : '?') + '_zoe=' + Date.now();
                    console.log('ZOE Update: a consultar raw (cache-buster) →', rawUrl);
                    const html = await new Promise((resolve, reject) => {
                        GM_xmlhttpRequest({
                            method: 'GET', url: rawUrl, timeout: 15000,
                            headers: { 'Cache-Control': 'no-cache', 'Pragma': 'no-cache' },
                            onload: (r) => { if (r.status === 200 && r.responseText) resolve(r.responseText); else reject(new Error('status=' + r.status)); },
                            onerror: (e) => reject(e),
                            ontimeout: () => reject(new Error('Timeout'))
                        });
                    });
                    const m = html.match(/\/\/\s*@version\s+([\d.]+)/);
                    if (m) {
                        remoteVersion = m[1];
                        console.log('ZOE Update: versão detetada no GitHub →', remoteVersion);
                    } else {
                        console.log('ZOE Update: não foi possível extrair @version do GitHub');
                    }
                }
            } catch (e) {
                console.log('ZOE Update: erro ao contactar o GitHub:', e && e.message ? e.message : String(e));
            }

            if (!remoteVersion) {
                console.log('ZOE Update: não foi possível verificar (a atualização nativa do Tampermonkey continua ativa via @updateURL)');
                GM_setValue(UPDATE_CHECK_KEY, Date.now());
                GM_setValue(UPDATE_CHECK_VERSION_KEY, SCRIPT_VERSION);
                return;
            }

            GM_setValue(UPDATE_CHECK_KEY, Date.now());
            GM_setValue(UPDATE_CHECK_VERSION_KEY, SCRIPT_VERSION);

            if (compareVersions(SCRIPT_VERSION, remoteVersion) < 0) {
                const snoozeUntil = GM_getValue(UPDATE_SNOOZE_KEY, 0);
                if (!manual && snoozeUntil > Date.now()) {
                    console.log('ZOE Update: nova versão disponível!', SCRIPT_VERSION, '->', remoteVersion, '— aviso silenciado até', new Date(snoozeUntil).toLocaleString());
                } else {
                    if (manual && snoozeUntil > Date.now()) {
                        console.log('ZOE Update: verificação manual — silêncio do aviso ignorado');
                    }
                    console.log('ZOE Update: nova versão disponível!', SCRIPT_VERSION, '->', remoteVersion);
                    showUpdateNotification(remoteVersion);
                }
            } else {
                console.log('ZOE Update: script está atualizado (v' + SCRIPT_VERSION + ')');
            }
        } catch(e) {
            console.log('ZOE Update: erro ao verificar atualizações:', e && e.message ? e.message : String(e));
        }
    }

    async function fetchVersionsFromCommits() {
        const out = [];
        try {
            const commits = await new Promise((resolve, reject) => {
                GM_xmlhttpRequest({
                    method: 'GET',
                    url: 'https://api.github.com/repos/' + GITHUB_REPO + '/commits?path=zoe_clash.user.js&per_page=100',
                    timeout: 15000,
                    headers: { 'Accept': 'application/vnd.github+json' },
                    onload: (r) => { if (r.status === 200 && r.responseText) resolve(JSON.parse(r.responseText)); else reject(new Error('status=' + r.status)); },
                    onerror: (e) => reject(e),
                    ontimeout: () => reject(new Error('Timeout'))
                });
            });
            const seen = new Set();
            for (const c of commits.slice(0, 30)) {
                const sha = c && c.sha;
                if (!sha) continue;
                try {
                    const text = await new Promise((resolve, reject) => {
                        GM_xmlhttpRequest({
                            method: 'GET',
                            url: 'https://raw.githubusercontent.com/' + GITHUB_REPO + '/' + sha + '/zoe_clash.user.js',
                            timeout: 15000,
                            onload: (r) => { if (r.status === 200 && r.responseText) resolve(r.responseText); else reject(new Error('status=' + r.status)); },
                            onerror: (e) => reject(e),
                            ontimeout: () => reject(new Error('Timeout'))
                        });
                    });
                    const m = text.match(/\/\/\s*@version\s+([\d.]+)/);
                    if (!m) continue;
                    if (seen.has(m[1])) continue;
                    seen.add(m[1]);
                    out.push({ tag: sha, name: 'v' + m[1] });
                } catch (e) {}
            }
        } catch (e) {
            console.log('ZOE VersionHistory: commits falhou:', e && e.message ? e.message : String(e));
        }
        out.sort((a, b) => compareVersions(b.name.replace(/^v/, ''), a.name.replace(/^v/, '')));
        return out;
    }

    async function fetchAvailableVersions() {
        const out = [];
        try {
            const data = await new Promise((resolve, reject) => {
                GM_xmlhttpRequest({
                    method: 'GET',
                    url: 'https://api.github.com/repos/' + GITHUB_REPO + '/releases',
                    timeout: 15000,
                    headers: { 'Accept': 'application/vnd.github+json' },
                    onload: (r) => { if (r.status === 200 && r.responseText) resolve(JSON.parse(r.responseText)); else reject(new Error('status=' + r.status)); },
                    onerror: (e) => reject(e),
                    ontimeout: () => reject(new Error('Timeout'))
                });
            });
            for (const rel of data) { if (rel.tag_name) out.push({ tag: rel.tag_name, name: rel.name || rel.tag_name }); }
        } catch (e) {
            console.log('ZOE VersionHistory: releases falhou:', e && e.message ? e.message : String(e));
        }
        if (out.length === 0) {
            try {
                const data = await new Promise((resolve, reject) => {
                    GM_xmlhttpRequest({
                        method: 'GET',
                        url: 'https://api.github.com/repos/' + GITHUB_REPO + '/tags',
                        timeout: 15000,
                        onload: (r) => { if (r.status === 200 && r.responseText) resolve(JSON.parse(r.responseText)); else reject(new Error('status=' + r.status)); },
                        onerror: (e) => reject(e),
                        ontimeout: () => reject(new Error('Timeout'))
                    });
                });
                for (const tg of data) { if (tg.name) out.push({ tag: tg.name, name: tg.name }); }
            } catch (e) {
                console.log('ZOE VersionHistory: tags falhou:', e && e.message ? e.message : String(e));
            }
        }
        if (out.length === 0) {
            const fromCommits = await fetchVersionsFromCommits();
            if (fromCommits.length > 0) {
                console.log('ZOE VersionHistory: versões obtidas dos commits =', fromCommits.map(v => v.name));
                out.push(...fromCommits);
            }
        }
        return out;
    }

    function rawUrlForTag(tag) {
        return 'https://raw.githubusercontent.com/' + GITHUB_REPO + '/' + encodeURIComponent(tag) + '/zoe_clash.user.js';
    }

    async function showVersionHistory() {
        const modalId = 'zoe-version-history';
        const existing = document.getElementById(modalId);
        if (existing) existing.remove();
        const modal = document.createElement('div');
        modal.id = modalId;
        modal.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.6);z-index:10000001;display:flex;align-items:center;justify-content:center;';
        modal.innerHTML = '<div style="background:#fff;color:#222;padding:20px 24px;border-radius:10px;max-width:380px;width:90%;max-height:80%;overflow:auto;font-family:Segoe UI,Arial,sans-serif;">' +
            '<div style="position:relative;text-align:center;margin-bottom:12px;"><b style="font-size:16px">' + t('versionHistory') + '</b><span style="cursor:pointer;font-size:20px;position:absolute;right:0;top:50%;transform:translateY(-50%)" id="' + modalId + '-close">✕</span></div>' +
            '<div id="' + modalId + '-list" style="font-size:14px">A carregar...</div></div>';
        document.body.appendChild(modal);
        modal.addEventListener('click', (e) => { if (e.target === modal || e.target.id === modalId + '-close') modal.remove(); });
        const listEl = modal.querySelector('#' + modalId + '-list');
        try {
            const versions = await fetchAvailableVersions();
            if (versions.length === 0) {
                listEl.textContent = 'Nenhuma versão anterior disponível.';
            } else {
                const verOf = (v) => {
                    const m = String((v.name || '') + ' ' + (v.tag || '')).match(/(\d+(?:\.\d+)+)/);
                    return m ? m[1] : null;
                };
                let latestVersion = null;
                versions.forEach(v => {
                    const ver = verOf(v);
                    if (ver && (!latestVersion || compareVersions(ver, latestVersion) > 0)) latestVersion = ver;
                });
                listEl.innerHTML = '';
                versions.forEach(v => {
                    const item = document.createElement('div');
                    item.style.cssText = 'padding:8px 10px;border:1px solid #eee;border-radius:6px;margin-bottom:8px;display:flex;justify-content:space-between;align-items:center;';
                    const ver = verOf(v);
                    const isCurrent = ver && compareVersions(ver, SCRIPT_VERSION) === 0;
                    const isLatest = ver && latestVersion && compareVersions(ver, latestVersion) === 0;
                    let suffix = '';
                    let color = '';
                    if (isCurrent) {
                        suffix = ' (versão atual)';
                        color = isLatest ? '#2e7d32' : '#c62828';
                    } else if (isLatest) {
                        suffix = ' (versão mais recente)';
                        color = '#2e7d32';
                    }
                    const labelStyle = color ? 'color:' + color + ';font-weight:bold;' : '';
                    item.innerHTML = '<span style="' + labelStyle + '">' + (v.name || v.tag) + suffix + '</span>';
                    const actions = document.createElement('div');
                    actions.style.cssText = 'display:flex;align-items:center;gap:6px;';
                    // 🆕 só nas versões com a janela de novidades (a atual e as que
                    // já têm pontos no histórico); nas anteriores nem aparece.
                    if (ver && whatsNewNumsFor(ver)) {
                        const whatsNewBtn = document.createElement('button');
                        whatsNewBtn.textContent = '🆕';
                        whatsNewBtn.style.cssText = 'background:#fff;border:1px solid #ddd;border-radius:4px;padding:2px 8px;font-size:15px;line-height:1.2;cursor:pointer;';
                        whatsNewBtn.onclick = () => { showWhatsNewModal(ver); };
                        actions.appendChild(whatsNewBtn);
                    }
                    const btn = document.createElement('button');
                    btn.textContent = 'Instalar';
                    btn.style.cssText = 'background:#4CAF50;color:#fff;border:none;padding:5px 12px;border-radius:4px;cursor:pointer;';
                    btn.onclick = () => { window.open(rawUrlForTag(v.tag), '_blank'); };
                    actions.appendChild(btn);
                    item.appendChild(actions);
                    listEl.appendChild(item);
                });
            }
        } catch (e) {
            listEl.textContent = 'Erro ao carregar versões: ' + (e && e.message ? e.message : String(e));
        }
    }
    window.showVersionHistory = showVersionHistory;

    // --- Novidades nesta versão (uma vez por versão) ---
    // A versão é gravada assim que a janela aparece, para que um reload nunca
    // a volte a mostrar; só aparece de novo noutra versão.
    // Pontos de uma janela, a partir dos números dos whatsNewN dessa versão.
    // Sem números não há pontos: uma versão que não esteja registada acima não
    // mostra janela nenhuma (nunca se misturam pontos de versões antigas).
    function whatsNewItems(nums) {
        const items = [];
        for (const n of (nums || [])) {
            const txt = t('whatsNew' + n);
            if (!txt || txt === 'whatsNew' + n) continue;
            items.push({ text: txt, type: WHATS_NEW_TYPES[n - 1] === 'new' ? 'new' : 'improvement' });
        }
        return items.filter(it => it.type === 'new').concat(items.filter(it => it.type === 'improvement'));
    }

    // Números dos pontos de uma versão: a que está a correr vem do @version, as
    // outras do histórico. Sem nada registado devolve null (não há 🆕 nem janela).
    function whatsNewNumsFor(version) {
        if (version === SCRIPT_VERSION) return WHATS_NEW_CURRENT;
        return WHATS_NEW_OLD[version] || null;
    }

    function showWhatsNewModal(version) {
        const modalId = 'zoe-whats-new';
        if (document.getElementById(modalId)) return;
        const ver = version || SCRIPT_VERSION;
        const items = whatsNewItems(whatsNewNumsFor(ver));
        if (items.length === 0) return;
        const accent = detectCurrentSport() === 'hockey' ? '#2196F3' : '#4CAF50';
        const titleKey = ver === SCRIPT_VERSION ? 'whatsNewTitle' : 'whatsNewTitleVersion';
        const modal = document.createElement('div');
        modal.id = modalId;
        modal.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.6);z-index:10000002;display:flex;align-items:center;justify-content:center;font-family:Segoe UI,Arial,sans-serif;';
        modal.innerHTML =
            '<div style="background:#fff;color:#222;border-radius:12px;max-width:460px;width:92%;max-height:90%;overflow:auto;box-shadow:0 10px 30px rgba(0,0,0,0.35);">' +
                '<div style="background:' + accent + ';color:#fff;padding:16px 44px;border-radius:12px 12px 0 0;position:relative;text-align:center;">' +
                    '<b style="font-size:16px;display:block;">' + t(titleKey).replace('{version}', ver) + '</b>' +
                    '<span id="' + modalId + '-close" style="cursor:pointer;font-size:20px;line-height:1;position:absolute;right:14px;top:50%;transform:translateY(-50%);">✕</span>' +
                '</div>' +
                '<div id="' + modalId + '-list" style="padding:16px 20px 4px;font-size:14px;line-height:1.45;"></div>' +
                '<div id="' + modalId + '-note" style="padding:0 20px 4px;font-size:12px;line-height:1.4;color:#888;text-align:left;"></div>' +
                '<div style="padding:8px 20px 18px;text-align:center;">' +
                    '<button id="' + modalId + '-ok" style="background:' + accent + ';color:#fff;border:none;padding:10px 22px;border-radius:8px;font-size:14px;font-weight:bold;cursor:pointer;">' + t('whatsNewClose') + '</button>' +
                '</div>' +
            '</div>';

        const noteEl = modal.querySelector('#' + modalId + '-note');
        if (noteEl) noteEl.textContent = t('whatsNewNote');

        const listEl = modal.querySelector('#' + modalId + '-list');
        for (const it of items) {
            const isNew = it.type === 'new';
            const row = document.createElement('div');
            row.style.cssText = 'display:flex;gap:8px;margin-bottom:10px;align-items:flex-start;';
            const tag = document.createElement('span');
            tag.textContent = isNew ? t('tagNew') : t('tagImprovement');
            tag.style.cssText = 'background:' + (isNew ? accent : '#B8860B') + ';color:#fff;font-size:11px;font-weight:bold;padding:2px 8px;border-radius:10px;white-space:nowrap;flex:0 0 auto;margin-top:1px;';
            const text = document.createElement('span');
            // pre-line: os textos das novidades podem trazer quebras de linha (\n).
            text.style.cssText = 'white-space:pre-line;';
            // Título em **negrito** na sua própria linha: cada trecho **…** vira
            // um <strong> e, se a seguir vem uma quebra de linha, o resto do
            // texto continua na linha seguinte (white-space: pre-line).
            {
                let rest = String(it.text || '');
                const boldRe = /\*\*([^*]+)\*\*/;
                let m;
                while ((m = boldRe.exec(rest)) !== null) {
                    if (m.index > 0) text.appendChild(document.createTextNode(rest.slice(0, m.index)));
                    const strong = document.createElement('strong');
                    strong.textContent = m[1];
                    text.appendChild(strong);
                    rest = rest.slice(m.index + m[0].length);
                    if (rest.charAt(0) === '\n') {
                        text.appendChild(document.createTextNode('\n'));
                        rest = rest.slice(1);
                    }
                }
                if (rest) text.appendChild(document.createTextNode(rest));
            }
            row.appendChild(tag);
            row.appendChild(text);
            listEl.appendChild(row);
        }

        document.body.appendChild(modal);
        // Só a versão que está a correr conta como "vista"; rever a janela de uma
        // versão antiga pelo Histórico não mexe no marcador.
        if (ver === SCRIPT_VERSION) {
            try { GM_setValue(WELCOME_SEEN_KEY, SCRIPT_VERSION); } catch(e) {}
        }
        console.log('ZOE: modal "Novidades" mostrada v' + ver);

        const close = () => {
            const el = document.getElementById(modalId);
            if (el) el.remove();
        };
        const closeBtn = modal.querySelector('#' + modalId + '-close');
        if (closeBtn) closeBtn.addEventListener('click', close);
        const okBtn = modal.querySelector('#' + modalId + '-ok');
        if (okBtn) okBtn.addEventListener('click', close);
        modal.addEventListener('click', (e) => { if (e.target === modal) close(); });
    }
    // Voltar a ver a janela à mão: basta escrever showWhatsNew() na consola do
    // DevTools, numa página do ManagerZone.
    try { unsafeWindow.showWhatsNew = showWhatsNewModal; } catch(e) {}
    window.showWhatsNew = showWhatsNewModal;

    function showUpdateNotification(remoteVersion) {
        // Não mostrar notificação se já estiver aberta
        if (document.getElementById('zoe-update-notification')) return;
        // O utilizador já clicou em "Atualizar agora" nesta página para esta versão.
        // Só deve voltar a aparecer após navegar/recarregar e se a versão instalada
        // continuar desatualizada (a comparação é refeita no arranque).
        if (remoteVersion && window._zoeUpdateDismissedVersion === remoteVersion) {
            console.log('ZOE Update: aviso já fechado nesta página para a versão', remoteVersion);
            return;
        }

        // Detectar desporto atual para definir cor
        const sport = detectCurrentSport();
        const sportColors = {
            soccer: {
                bg: 'linear-gradient(135deg, #4CAF50 0%, #2E7D32 100%)',
                shadow: 'rgba(76, 175, 80, 0.4)',
                button: '#4CAF50',
                icon: '⚽'
            },
            hockey: {
                bg: 'linear-gradient(135deg, #2196F3 0%, #1565C0 100%)',
                shadow: 'rgba(33, 150, 243, 0.4)',
                button: '#2196F3',
                icon: '🏒'
            }
        };
        const colors = sportColors[sport] || sportColors.soccer;

        const notification = document.createElement('div');
        notification.id = 'zoe-update-notification';
        notification.style.cssText = `
            position: fixed;
            top: 20px;
            right: 20px;
            background: ${colors.bg};
            color: white;
            padding: 16px 20px;
            border-radius: 12px;
            box-shadow: 0 6px 20px ${colors.shadow};
            z-index: 9999999;
            font-family: 'Segoe UI', Arial, sans-serif;
            font-size: 14px;
            max-width: 320px;
            animation: slideIn 0.3s ease-out;
        `;

        notification.innerHTML = `
            <style>
                @keyframes slideIn {
                    from { transform: translateX(400px); opacity: 0; }
                    to { transform: translateX(0); opacity: 1; }
                }
                @keyframes pulse {
                    0%, 100% { transform: scale(1); }
                    50% { transform: scale(1.05); }
                }
            </style>
            <div style="display: flex; align-items: center; margin-bottom: 10px;">
                <span style="font-size: 24px; margin-right: 10px; animation: pulse 2s infinite;">${colors.icon} 🚀</span>
                <div style="font-weight: bold; font-size: 16px;">${t('newVersionAvailable')}</div>
            </div>
            <div style="margin-bottom: 12px; opacity: 0.9;">
                <div>${t('currentVersion')}: <span style="background: rgba(255,255,255,0.2); padding: 2px 8px; border-radius: 4px;">${SCRIPT_VERSION}</span></div>
                <div style="margin-top: 4px;">${t('remoteVersionLabel')}: <span style="background: rgba(255,255,255,0.3); padding: 2px 8px; border-radius: 4px; font-weight: bold;">${remoteVersion}</span></div>
            </div>
            <div style="display: flex; gap: 10px;">
                <a id="zoe-update-now"
                   href="${GITHUB_RAW_URL || 'https://update.greasefork.org/scripts/' + SCRIPT_ID + '/ZOE-Clash-Screenshot.user.js'}"
                   target="_blank"
                   rel="noopener noreferrer"
                   style="background: white; color: ${colors.button}; padding: 10px 20px;
                          border-radius: 8px; text-decoration: none; font-weight: bold;
                          display: inline-block; flex: 1; text-align: center; transition: transform 0.2s;"
                   onmouseover="this.style.transform='scale(1.05)'"
                   onmouseout="this.style.transform='scale(1)'">
                    Atualizar agora
                </a>
                <button id="zoe-update-ignore"
                        style="background: rgba(255,255,255,0.2); border: none; color: white;
                               padding: 10px 16px; border-radius: 8px; cursor: pointer;
                               transition: background 0.2s;"
                        onmouseover="this.style.background='rgba(255,255,255,0.3)'"
                        onmouseout="this.style.background='rgba(255,255,255,0.2)'">
                    Ignorar
                </button>
            </div>
            <div style="margin-top:8px;text-align:center;">
                <a href="javascript:void(0)" id="zoe-update-version-history" style="color:white;text-decoration:underline;font-size:13px;cursor:pointer;">${t('versionHistory')}</a>
            </div>
        `;
        document.body.appendChild(notification);

        const historyLink = notification.querySelector('#zoe-update-version-history');
        if (historyLink) {
            historyLink.onclick = (e) => {
                e.preventDefault();
                showVersionHistory();
            };
        }

        const ignoreBtn = notification.querySelector('#zoe-update-ignore');
        if (ignoreBtn) {
            ignoreBtn.onclick = () => {
                const until = Date.now() + UPDATE_SNOOZE_MS;
                GM_setValue(UPDATE_SNOOZE_KEY, until);
                console.log('ZOE Update: aviso ignorado até', new Date(until).toLocaleString());
                notification.remove();
            };
        }

        // "Atualizar agora": fecha a modal imediatamente. Não usa snooze persistente
        // (ao contrário de "Ignorar"), porque após reload a versão deve ser comparada
        // outra vez: se ainda estiver desatualizada, o aviso volta a aparecer.
        const updateNowLink = notification.querySelector('#zoe-update-now');
        if (updateNowLink) {
            updateNowLink.addEventListener('click', () => {
                window._zoeUpdateDismissedVersion = remoteVersion;
                console.log('ZOE Update: "Atualizar agora" clicado — aviso fechado até à próxima navegação/recarregamento');
                // Deixa o browser abrir o link primeiro e só depois remove a modal.
                setTimeout(() => {
                    const notif = document.getElementById('zoe-update-notification');
                    if (notif) notif.remove();
                }, 0);
            });
        }

        // Auto-remove após 1 minuto
        setTimeout(() => {
            const notif = document.getElementById('zoe-update-notification');
            if (notif) notif.remove();
        }, 60000);
    }

    if (location.hostname !== 'www.managerzone.com') return;

    // Verificação de atualizações: imediata no arranque e depois de hora a hora.
    // Só no Managerzone; se o body ainda não existir, espera pelo DOMContentLoaded.
    if (document.body) {
        checkForUpdates();
    } else {
        document.addEventListener('DOMContentLoaded', function() { checkForUpdates(); }, { once: true });
    }
    setInterval(checkForUpdates, 3600000);

    function detectCurrentSport() {
        const urlParam = (window.location.search.match(/changesport=(soccer|hockey)/) || [])[1];
        if (urlParam) { console.log('ZOE detectCurrentSport: sport via URL =', urlParam); return urlParam; }
        const html = document.documentElement.innerHTML;
        const m = html.match(/var\s+ajaxSport\s*=\s*"(soccer|hockey)"/);
        const sport = m ? m[1] : 'soccer';
        console.log('ZOE detectCurrentSport: sport =', sport);
        return sport;
    }

    // Nome dentro de uma linha da tabela do Clash (ou da lista de desafios)?
    // Esses nomes são os dos membros das duas federações, nunca o da sessão.
    function zoeInsideClashRow(el) {
        try { return !!(el && el.closest && el.closest('#clash_table, .challenges-list')); } catch(e) { return false; }
    }

    // Utilizador da sessão. No telemóvel o layout pode não ter #header-username
    // e os fallbacks antigos (link de perfil "perto do topo do ecrã", primeiro
    // `.username` da página) apontavam para as linhas da tabela do Clash: com a
    // página deslocada, o script tomava outro manager por nós e destacava o
    // adversário desse manager. Nenhum nome da tabela serve de sessão.
    function resolveSessionUser() {
        let headerUser = null;
        try { headerUser = document.getElementById('header-username'); } catch(e) { headerUser = null; }
        if (headerUser) {
            const name = String(headerUser.textContent || '').trim();
            // Pode existir vazio no telemóvel: continuar em vez de devolver ''.
            if (name) {
                console.log('ZOE: Username detetado (header-username):', name);
                return name;
            }
        }
        const navSelectors = ['nav', 'header', '.top-bar', '.nav-bar', '#header', '.user-menu', '#navigation'];
        for (const sel of navSelectors) {
            let container = null;
            try { container = document.querySelector(sel); } catch(e) { container = null; }
            if (!container || zoeInsideClashRow(container)) continue;
            let link = null;
            try { link = container.querySelector('a[href*="p=profile"]'); } catch(e) { link = null; }
            if (!link) continue;
            const name = String(link.textContent || '').trim();
            if (!name) continue;
            console.log('ZOE: Username detetado (nav):', name);
            return name;
        }
        let allLinks = [];
        try { allLinks = Array.from(document.querySelectorAll('a[href*="p=profile"]')); } catch(e) { allLinks = []; }
        for (const link of allLinks) {
            if (zoeInsideClashRow(link)) continue;
            const rect = link.getBoundingClientRect();
            if (rect.top >= 150) continue;
            const name = String(link.textContent || '').trim();
            if (!name) continue;
            console.log('ZOE: Username detetado (topo):', name);
            return name;
        }
        let userEl = null;
        try {
            const list = Array.from(document.querySelectorAll('.user-name, .username, #user-name, .logged-user, .profile-name'));
            userEl = list.find(function(x) { return !zoeInsideClashRow(x); }) || null;
        } catch(e) { userEl = null; }
        if (userEl) {
            const name = String(userEl.textContent || '').trim();
            if (name) {
                console.log('ZOE: Username detetado (elemento):', name);
                return name;
            }
        }
        console.log('ZOE: Nao foi possivel detetar o username atual');
        return '';
    }

    // Resolvido uma vez por carregamento: o destaque do Clash corre a cada
    // mutação da página e um valor que mudasse a meio trocava o par atribuído.
    function detectCurrentUser() {
        if (window.__zoeSessionUser) return window.__zoeSessionUser;
        let name = '';
        try { name = resolveSessionUser() || ''; } catch(e) { name = ''; }
        if (!name) return null;
        try { window.__zoeSessionUser = name; } catch(e) {}
        return name;
    }

    // --- Page Lock ---

    let _zoePageLockActive = false;
    let _zoeLockOverlay = null;

    // --- Tab ativa + lock entre separadores ---

        const RUN_LOCK_KEY = 'zoe_flow_run_lock';
    let _zoeRunLockToken = null;
    let _zoeRunLockClaimedAt = null;
    let _zoeRunLockHeartbeat = null;
    const RUN_LOCK_TTL = 2 * 60000; // 2 minutos — expira rapidamente se o script morrer
    const RUN_LOCK_HEARTBEAT = 30000; // renovar a cada 30 segundos

    function zoeLockRead(key) {
        try { return JSON.parse(GM_getValue(key, 'null')); } catch(e) { return null; }
    }
    function zoeLockSleep(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    // Adquirir o lock com confirmação por releitura. Sem isto, duas abas que
    // arrancam no mesmo segundo podem ler "sem lock" ao mesmo tempo, escrever
    // o seu pedido por cima uma da outra e correr as duas (corrida de arranque).
    // Protocolo: cada aba escreve o seu token, espera um pouco e volta a ler.
    // O token guardado é o dono atual. Se outra aba escreveu entretanto, ganha
    // de forma determinística o token mais pequeno: quem vê um token maior do
    // que o seu volta a escrever o seu; quem vê um token menor cede. Antes de
    // se declarar vencedora, cada aba espera ainda uma pausa de confirmação,
    // para dar tempo a que essa releitura aconteça mesmo com arranques juntos.
    async function acquireRunLock() {
        try {
            const now = Date.now();
            let lock = zoeLockRead(RUN_LOCK_KEY);

            console.log('ZOE AutoRun: estado do lock -', lock ? 'existe' : 'não existe',
                        lock ? '(token: ' + String(lock.token || '').substring(0,8) + '..., expiry: ' + new Date(lock.expiry).toLocaleString() + ')' : '');

            // Se o lock existe mas expirou, limpar. Só uma aba limpa: se já não
            // está lá o mesmo token expirado, outra aba já tratou disso (ou já
            // reclamou o lock) e não devemos acordar todas ao mesmo tempo.
            if (lock && lock.expiry <= now) {
                const expiredToken = lock.token;
                const again = zoeLockRead(RUN_LOCK_KEY);
                if (again && again.token === expiredToken && again.expiry <= Date.now()) {
                    console.log('ZOE AutoRun: lock expirado, a limpar...');
                    GM_setValue(RUN_LOCK_KEY, 'null');
                    lock = null;
                } else if (again) {
                    lock = again; // outra aba já limpou/reclamou: usar o estado atual
                } else {
                    lock = null;
                }
            }

            // Se o lock existe de outro separador e ainda não expirou, não há corrida: ceder já.
            if (lock && lock.expiry > now && lock.token !== _zoeRunLockToken) {
                console.log('ZOE AutoRun: lock ativo de outro separador, a saltar');
                return false;
            }

            const myToken = Math.random().toString(36).slice(2) + '-' + now.toString(36) + '-' + Math.random().toString(36).slice(2);
            _zoeRunLockToken = myToken;
            _zoeRunLockClaimedAt = now;
            const claim = () => {
                const n = Date.now();
                GM_setValue(RUN_LOCK_KEY, JSON.stringify({ token: myToken, expiry: n + RUN_LOCK_TTL, claimedAt: _zoeRunLockClaimedAt }));
            };
            claim();

            for (let round = 0; round < 3; round++) {
                await zoeLockSleep(200 + Math.floor(Math.random() * 250));
                const cur = zoeLockRead(RUN_LOCK_KEY);
                if (cur && cur.token === myToken) {
                    // Pausa de confirmação: tempo para outra aba que acordou
                    // entretanto reclamar por cima, em vez de nos declararmos
                    // vencedores logo na primeira leitura.
                    await zoeLockSleep(500 + Math.floor(Math.random() * 300));
                    const cur2 = zoeLockRead(RUN_LOCK_KEY);
                    if (cur2 && cur2.token === myToken) {
                        console.log('ZOE AutoRun: novo lock criado (token: ' + myToken.substring(0,8) + '..., TTL: ' + (RUN_LOCK_TTL/60000) + ' min)');
                        return true;
                    }
                    console.log('ZOE AutoRun: outro separador ganhou o lock na confirmação, a saltar');
                    _zoeRunLockToken = null;
                    _zoeRunLockClaimedAt = null;
                    return false;
                }
                if (cur && cur.token && cur.token < myToken) {
                    console.log('ZOE AutoRun: outro separador ganhou o lock na corrida de arranque, a saltar');
                    _zoeRunLockToken = null;
                    _zoeRunLockClaimedAt = null;
                    return false;
                }
                // O valor guardado é de outra aba com token maior, ou foi apagado.
                // Reclamar outra vez, mas só depois de confirmar que o valor
                // atual não é um lock válido de outra aba: sem isto, uma aba
                // pode apagar o lock válido de quem já ganhou e acordar todas.
                const cur3 = zoeLockRead(RUN_LOCK_KEY);
                const n3 = Date.now();
                if (cur3 && cur3.token !== myToken && cur3.expiry > n3) {
                    if (cur3.token < myToken) {
                        console.log('ZOE AutoRun: outro separador ganhou o lock na corrida de arranque, a saltar');
                        _zoeRunLockToken = null;
                        _zoeRunLockClaimedAt = null;
                        return false;
                    }
                    console.log('ZOE AutoRun: corrida de arranque continua, a reclamar outra vez');
                }
                claim();
            }
            console.log('ZOE AutoRun: lock não confirmado após a corrida de arranque, a saltar');
            _zoeRunLockToken = null;
            _zoeRunLockClaimedAt = null;
            return false;
        } catch(e) {
            console.log('ZOE AutoRun: erro ao adquirir lock:', e.message, '- a permitir execução mesmo assim');
            return true;
        }
    }

    function refreshRunLock() {
        if (!_zoeRunLockToken) return;
        try {
            const now = Date.now();
            GM_setValue(RUN_LOCK_KEY, JSON.stringify({ token: _zoeRunLockToken, expiry: now + RUN_LOCK_TTL, claimedAt: _zoeRunLockClaimedAt }));
        } catch(e) {}
    }

    function startRunLockHeartbeat() {
        stopRunLockHeartbeat();
        _zoeRunLockHeartbeat = setInterval(() => {
            if (!_zoeRunLockToken) { stopRunLockHeartbeat(); return; }
            refreshRunLock();
        }, RUN_LOCK_HEARTBEAT);
    }

    function stopRunLockHeartbeat() {
        if (_zoeRunLockHeartbeat) { clearInterval(_zoeRunLockHeartbeat); _zoeRunLockHeartbeat = null; }
    }

    function releaseRunLock() {
        try {
            stopRunLockHeartbeat();
            const raw = GM_getValue(RUN_LOCK_KEY, 'null');
            let lock = null;
            try { lock = JSON.parse(raw); } catch(e) { lock = null; }
            if (lock && lock.token === _zoeRunLockToken) {
                GM_setValue(RUN_LOCK_KEY, 'null');
                console.log('ZOE AutoRun: lock libertado');
            }
            _zoeRunLockToken = null;
            _zoeRunLockClaimedAt = null;
        } catch(e) {}
    }

    // --- Lock próprio do Lembrete do Desafio ---
    // O lock do fluxo do Clash serve para não correr dois fluxos ao mesmo tempo.
    // O lembrete é independente e não deve ficar bloqueado por um fluxo longo
    // (ou por um modal de publicação pendente) noutro separador. Este lock
    // impede apenas dois Lembretes do Desafio simultâneos entre separadores.
    const AUTOMSG_LOCK_KEY = 'zoe_automessage_run_lock';
    let _zoeAutoMsgLockToken = null;
    let _zoeAutoMsgLockKey = null;
    let _zoeAutoMsgLockHeartbeat = null;
    const AUTOMSG_LOCK_TTL = 3 * 60000;      // 3 minutos sem heartbeat = lock morto
    const AUTOMSG_LOCK_HEARTBEAT = 30000;    // renovar a cada 30 segundos
    // Um lock cujo heartbeat já não é renovado há este tempo pertence a um
    // separador que morreu (página atualizada/fechada a meio do envio). Fica
    // acima de 2x o heartbeat porque numa aba escondida o browser só deixa
    // correr timers ~1x por minuto; assim não se rouba o lock a quem está vivo.
    const AUTOMSG_LOCK_STALE = 130000;       // 2 min 10 s sem heartbeat = dono morto

    function acquireAutoMsgLock(sport) {
        try {
            const now = Date.now();
            // Um lock por desporto: o lembrete do futebol não deve ficar à espera
            // do lembrete do hóquei (nem de um fluxo do Clash noutro separador).
            const key = AUTOMSG_LOCK_KEY + '_' + (sport || 'default');
            let lock = null;
            try { lock = JSON.parse(GM_getValue(key, 'null')); } catch(e) { lock = null; }
            if (lock && lock.expiry <= now) {
                console.log('ZOE AutoMsg: lock do lembrete expirado, a limpar...');
                GM_setValue(key, 'null');
                lock = null;
            }
            if (lock && lock.expiry > now && lock.token !== _zoeAutoMsgLockToken) {
                // Distinguir "outro separador está mesmo a enviar" de "o separador
                // que estava a enviar já morreu": só o primeiro deve bloquear.
                const beat = Number(lock.beat) || (Number(lock.expiry) - AUTOMSG_LOCK_TTL);
                const beatAge = now - beat;
                if (beatAge > AUTOMSG_LOCK_STALE) {
                    console.log('ZOE AutoMsg: lock do lembrete de um separador inativo (sem heartbeat há ' + Math.round(beatAge / 1000) + 's, expiry: ' + new Date(lock.expiry).toLocaleString() + '), a assumir...');
                } else {
                    console.log('ZOE AutoMsg: outro separador já está a enviar o lembrete (expiry: ' + new Date(lock.expiry).toLocaleString() + ', heartbeat há ' + Math.round(beatAge / 1000) + 's' + (Number(lock.beat) ? '' : ', lock sem beat — versão antiga') + ')');
                    return false;
                }
            }
            _zoeAutoMsgLockKey = key;
            _zoeAutoMsgLockToken = Math.random().toString(36).slice(2) + now.toString(36);
            GM_setValue(key, JSON.stringify({ token: _zoeAutoMsgLockToken, expiry: now + AUTOMSG_LOCK_TTL, beat: now }));
            // Confirmar que ficámos mesmo com o lock (evita corrida entre separadores).
            let check = null;
            try { check = JSON.parse(GM_getValue(key, 'null')); } catch(e) { check = null; }
            if (!check || check.token !== _zoeAutoMsgLockToken) {
                console.log('ZOE AutoMsg: outro separador ganhou o lock do lembrete, a aguardar');
                _zoeAutoMsgLockToken = null;
                _zoeAutoMsgLockKey = null;
                return false;
            }
            console.log('ZOE AutoMsg: lock do lembrete criado (TTL: ' + (AUTOMSG_LOCK_TTL / 60000) + ' min)');
            return true;
        } catch(e) {
            console.log('ZOE AutoMsg: erro ao adquirir lock do lembrete:', e.message, '- a permitir execução mesmo assim');
            return true;
        }
    }
    function refreshAutoMsgLock() {
        if (!_zoeAutoMsgLockToken || !_zoeAutoMsgLockKey) return;
        try {
            const now = Date.now();
            GM_setValue(_zoeAutoMsgLockKey, JSON.stringify({ token: _zoeAutoMsgLockToken, expiry: now + AUTOMSG_LOCK_TTL, beat: now }));
        } catch(e) {}
    }
    function startAutoMsgLockHeartbeat() {
        stopAutoMsgLockHeartbeat();
        _zoeAutoMsgLockHeartbeat = setInterval(() => {
            if (!_zoeAutoMsgLockToken) { stopAutoMsgLockHeartbeat(); return; }
            refreshAutoMsgLock();
        }, AUTOMSG_LOCK_HEARTBEAT);
    }
    function stopAutoMsgLockHeartbeat() {
        if (_zoeAutoMsgLockHeartbeat) { clearInterval(_zoeAutoMsgLockHeartbeat); _zoeAutoMsgLockHeartbeat = null; }
    }
    function releaseAutoMsgLock() {
        try {
            stopAutoMsgLockHeartbeat();
            const key = _zoeAutoMsgLockKey;
            if (key) {
                let lock = null;
                try { lock = JSON.parse(GM_getValue(key, 'null')); } catch(e) { lock = null; }
                if (lock && lock.token === _zoeAutoMsgLockToken) {
                    GM_setValue(key, 'null');
                    console.log('ZOE AutoMsg: lock do lembrete libertado');
                }
            }
            _zoeAutoMsgLockToken = null;
            _zoeAutoMsgLockKey = null;
        } catch(e) {}
    }
    // Se a página for atualizada/fechada a meio de um envio, o lock ficava
    // gravado e o separador seguinte esperava o TTL todo a dizer que "outro
    // separador está a enviar" quando já ninguém estava. O envio morre com a
    // página, por isso libertar o lock ao sair é seguro.
    try {
        window.addEventListener('pagehide', function() {
            if (_zoeAutoMsgLockToken) releaseAutoMsgLock();
        });
    } catch(e) {}

    function _zoeBeforeUnloadHandler(e) {
        e.preventDefault();
        e.returnValue = '';
    }

    function setPageLock(locked) {
        if (locked === _zoePageLockActive) return;
        _zoePageLockActive = locked;
        if (locked) {
            window.addEventListener('beforeunload', _zoeBeforeUnloadHandler);
            if (!_zoeLockOverlay) {
                const lockColors = getSportStatusColors(detectCurrentSport());
                _zoeLockOverlay = document.createElement('div');
                _zoeLockOverlay.id = 'zoe-page-lock';
                _zoeLockOverlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;z-index:9999998;background:rgba(0,0,0,0.15);pointer-events:none;display:flex;align-items:flex-start;justify-content:center;padding-top:60px';
                _zoeLockOverlay.innerHTML = '<div style="background:' + lockColors.bg + ';border:2px solid ' + lockColors.border + ';border-radius:8px;padding:12px 24px;color:' + lockColors.text + ';font-family:Arial,sans-serif;font-size:14px;font-weight:bold;box-shadow:0 4px 16px rgba(0,0,0,0.5)">' + t('scriptRunningWarning') + '</div>';
                document.body.appendChild(_zoeLockOverlay);
            }
        } else {
            window.removeEventListener('beforeunload', _zoeBeforeUnloadHandler);
            if (_zoeLockOverlay && _zoeLockOverlay.parentNode) {
                _zoeLockOverlay.remove();
                _zoeLockOverlay = null;
            }
        }
    }

    // --- Clash Config ---

    function getClashConfigKey(sport) { return 'zoe_clash_config_' + sport; }
    function getClashConfig(sport) {
        try { return JSON.parse(GM_getValue(getClashConfigKey(sport), 'null')); } catch(e) { return null; }
    }
    function saveClashConfig(sport, cfg) { GM_setValue(getClashConfigKey(sport), JSON.stringify(cfg)); }
    function getClashSettings(sport) {
        const cfg = getClashConfig(sport);
        return {
            clashType: (cfg && cfg.clashType) || 'elo',
            teamsOffered: (cfg && cfg.teamsOffered) || 1,
            showUsers: (cfg && cfg.showUsers) || false,
            tableWidth: (cfg && cfg.tableWidth) || 90,
            imgSize: (cfg && cfg.imgSize) || 'large',
            showTeams: cfg ? cfg.showTeams !== false : true,
            showElo: cfg ? cfg.showElo !== false : true,
            showLmv: cfg ? cfg.showLmv !== false : true,
            showStats: cfg ? cfg.showStats !== false : true,
            guestbookTemplate: (cfg && cfg.guestbookTemplate) || '*image*',
            imgExpiration: (cfg && cfg.imgExpiration) || 2592000,
            askBeforePost: cfg ? cfg.askBeforePost === true : false,
            guestbookConfirm: cfg ? cfg.guestbookConfirm === true : false,
            imgScale: (cfg && cfg.imgScale) || 3,
            autoChineseSwitch: cfg ? cfg.autoChineseSwitch === true : true,
            boardType: (cfg && cfg.boardType) || 'federation',
            autoRun: cfg ? cfg.autoRun === true : false,
            autoRunBefore: (function(v) {
                if (v === 'none' || v === '' || v === null || v === undefined) return 1;
                if (typeof v === 'number') return Math.min(Math.max(Math.round(v), 0), 21);
                if (v === '1h') return 1; if (v === '3h') return 3; if (v === '6h') return 6; if (v === '12h') return 12;
                if (v === '1d') return 21; if (v === '2d') return 21;
                const n = parseInt(v, 10); return isNaN(n) ? 0 : Math.min(Math.max(n, 0), 21);
            })(cfg && cfg.autoRunBefore),
            autoMessage: cfg ? cfg.autoMessage === true : false,
            autoMessageBefore: (function(v) {
                if (v === null || v === undefined) return 24;
                const n = parseInt(v, 10); return isNaN(n) ? 24 : Math.min(Math.max(n, 12), 48);
            })(cfg && cfg.autoMessageBefore),
            autoMessageTemplate: (cfg && cfg.autoMessageTemplate) || '',
            chatToManagers: cfg ? cfg.chatToManagers === true : false,
            chatTemplate: (cfg && cfg.chatTemplate) || ''
        };
    }

    // --- Federation ID ---

    function getFedIdStorage() {
        const raw = GM_getValue(FED_ID_KEY, null);
        if (!raw) return { soccer: null, hockey: null };
        if (typeof raw === 'string') {
            try {
                const parsed = JSON.parse(raw);
                if (parsed && typeof parsed === 'object') {
                    if (parsed._version === 13) return parsed;
                    GM_setValue(FED_ID_KEY, JSON.stringify({ soccer: null, hockey: null, _version: 13 }));
                    return { soccer: null, hockey: null };
                }
            } catch(e) {}
            GM_setValue(FED_ID_KEY, JSON.stringify({ soccer: null, hockey: null, _version: 13 }));
            return { soccer: null, hockey: null };
        }
        if (typeof raw === 'object') {
            if (raw._version === 13) return raw;
            GM_setValue(FED_ID_KEY, JSON.stringify({ soccer: null, hockey: null, _version: 13 }));
            return { soccer: null, hockey: null };
        }
        return { soccer: null, hockey: null };
    }

    function getOurFedId() {
        const sport = detectCurrentSport();
        const ids = getFedIdStorage();
        return ids[sport] || null;
    }

    function saveOurFedId(id) {
        const sport = detectCurrentSport();
        const ids = getFedIdStorage();
        ids[sport] = String(id);
        ids._version = 13;
        GM_setValue(FED_ID_KEY, JSON.stringify(ids));
    }

    // Nome da nossa federação por desporto. É guardado sempre que o
    // extraímos do DOM ou do HTML do calendário, para que os AutoRuns em
    // páginas sem `.clash-standings`/#federation-select também o tenham.
    function getFedNameStorage() {
        try {
            const raw = GM_getValue(FED_NAME_KEY, '');
            if (!raw) return { soccer: '', hockey: '' };
            const parsed = (typeof raw === 'string') ? JSON.parse(raw) : raw;
            if (parsed && typeof parsed === 'object') {
                return { soccer: parsed.soccer || '', hockey: parsed.hockey || '' };
            }
        } catch(e) {}
        return { soccer: '', hockey: '' };
    }

    // "Taças & Ligas associadas" é o titulo de uma seccao da pagina de
    // federacoes, nao o nome da federacao. Como essa seccao tambem tem um link
    // com fid=<o nosso id>, era o primeiro candidato e ia parar a cache (e daí
    // a coluna "Federação" do Sheets). O mesmo acontece com os links de acção
    // da pagina de federacoes ("Atualizar lista", "Deixar Federação"), que
    // tambem levam fid=<o nosso id>. Nunca são aceites como nome.
    function isFedPlaceholderName(name) {
        // Alguns rótulos vêm com a entidade por descodificar ("Tornar
        // Principal&nbsp;", "Taças &amp; Ligas"): sem isto o link de acção
        // passava por nome da federação e ia para a cache/aba Sync.
        const s = String(name || '')
            .replace(/&(?:amp;)?nbsp;?/gi, ' ')
            .replace(/&#0*160;/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        if (!s) return true;
        // "Ver mais"/"See more": são links de widgets da página de federações,
        // não nomes de federação. Apareciam como primeiro .name-score da página
        // e iam para a cache/aba Sync como nome da federação.
        if (/^(?:ver|see|read|leer|mostrar|show)\s+(?:mais|more|m[áa]s)$/i.test(s)) return true;
        return /^(ta[çc]as?\s*(?:&|e|and)\s*ligas?(?:\s+associad[ao]s?)?|cups?\s*(?:&|and)\s*leagues?(?:\s+associated)?|associad[ao]s?|federation cups?|dados da federa[çc][ãa]o|federation data|(?:deixar|sair da|abandonar)\s+(?:a\s+)?federa[çc][ãa]o|leave\s+(?:the\s+)?federation|(?:dejar|salir de)\s+(?:la\s+)?federaci[óo]n|(?:atualizar|actualizar|update|refresh|recarregar|reload)(?:\s+(?:a\s+|la\s+|the\s+)?(?:lista|list|listado))?|(?:tornar|definir|marcar|fazer|colocar)\s+(?:como\s+)?principal|(?:hacer|poner|marcar)\s+(?:como\s+)?principal|(?:make|set)\s+(?:this\s+|it\s+)?(?:as\s+)?(?:the\s+|my\s+)?main)$/i.test(s);
    }

    // Compara nomes de federação ignorando acentos, maiúsculas e pontuação
    // ("(#58)Federação de Futebol de Portugal" == "Federação de Futebol de Portugal").
    function fedNamesLookAlike(a, b) {
        const norm = (s) => String(s || '')
            .replace(/[áàâãä]/gi, 'a').replace(/[éèêë]/gi, 'e').replace(/[íìîï]/gi, 'i')
            .replace(/[óòôõö]/gi, 'o').replace(/[úùûü]/gi, 'u').replace(/ç/gi, 'c')
            .replace(/[^a-z0-9]+/gi, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .toLowerCase();
        const x = norm(String(a || '').replace(/^\(#\d+\)\s*/, ''));
        const y = norm(b);
        if (!x || !y) return false;
        return x === y || x.indexOf(y) >= 0 || y.indexOf(x) >= 0;
    }

    // O layout móvel mostra o nome da federação abreviado ("FFP") na tabela
    // .clash-standings / no #federation-select, enquanto a página de federações
    // (o <title>) traz o nome completo. Sem esta comparação, o telemóvel
    // substituía na cache "FEDERAÇÃO DE FUTEBOL DE PORTUGAL" por "FFP" e a
    // coluna "Federação" da folha ficava diferente da do computador.
    function fedNameLooksShort(shortName, fullName) {
        const letras = (s) => String(s || '')
            .replace(/[áàâãä]/gi, 'a').replace(/[éèêë]/gi, 'e').replace(/[íìîï]/gi, 'i')
            .replace(/[óòôõö]/gi, 'o').replace(/[úùûü]/gi, 'u').replace(/ç/gi, 'c')
            .replace(/[^a-z0-9]+/gi, '')
            .toLowerCase();
        const s = letras(shortName);
        const f = letras(fullName);
        if (!s || !f || s === f) return false;
        if (s.length >= f.length) return false;
        const vazias = { de: 1, da: 1, do: 1, das: 1, dos: 1, e: 1, y: 1, of: 1, the: 1, and: 1, la: 1, el: 1, los: 1, las: 1 };
        const palavras = String(fullName || '')
            .replace(/[áàâãä]/gi, 'a').replace(/[éèêë]/gi, 'e').replace(/[íìîï]/gi, 'i')
            .replace(/[óòôõö]/gi, 'o').replace(/[úùûü]/gi, 'u').replace(/ç/gi, 'c')
            .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ');
        let sigla = '';
        let siglaTodas = '';
        for (const p of palavras) {
            if (!p) continue;
            siglaTodas += p.charAt(0);
            if (!vazias[p]) sigla += p.charAt(0);
        }
        if (s === sigla || s === siglaTodas) return true;
        // Nome claramente cortado ("FEDERAÇÃO DE FUTEBOL" de "FEDERAÇÃO DE
        // FUTEBOL DE PORTUGAL"): só conta quando perde várias letras.
        if (f.indexOf(s) === 0 && (f.length - s.length) >= 4) return true;
        return false;
    }

    function getCachedFedName(sport) {
        const names = getFedNameStorage();
        const name = names[sport || detectCurrentSport()] || '';
        return isFedPlaceholderName(name) ? '' : name;
    }

    function saveCachedFedName(sport, name) {
        const clean = String(name || '').trim();
        if (!clean || isFedPlaceholderName(clean)) return;
        const key = sport || detectCurrentSport();
        const names = getFedNameStorage();
        if (names[key] === clean) return;
        // Já temos o nome completo: uma versão abreviada (telemóvel) não o
        // substitui — só o contrário é que atualiza a cache.
        const atual = isFedPlaceholderName(names[key]) ? '' : String(names[key] || '').trim();
        if (atual && fedNameLooksShort(clean, atual)) {
            console.log('ZOE: nome da federação "' + clean + '" é a versão curta de "' + atual + '" — cache mantém o nome completo');
            return;
        }
        names[key] = clean;
        try { GM_setValue(FED_NAME_KEY, JSON.stringify(names)); } catch(e) {}
    }

    function detectFedIdFromHash() {
        const hash = window.location.hash;
        const url = window.location.href;
        console.log('ZOE DEBUG detectFedIdFromHash: URL =', url, '| hash =', hash);
        const match = hash.match(/fid=(\d+)/);
        if (match) {
            console.log('ZOE DEBUG detectFedIdFromHash: vai guardar fed ID', match[1], 'como nosso! URL:', url);
            saveOurFedId(match[1]);
            console.log('ZOE: Fed ID guardado do hash:', match[1]);
            return match[1];
        }
        console.log('ZOE DEBUG detectFedIdFromHash: nenhum fid no hash');
        return null;
    }

    function extractOurFedIdFromSelectVal() {
        const root = document.documentElement ? document.documentElement.outerHTML : (document.body ? document.body.innerHTML : '');
        const re = /\$\s*\(\s*(?:&quot;|"|')#federation-select(?:&quot;|"|')\s*\)\s*\.val\s*\(\s*["']?(\d+)["']?\s*\)/;
        const m = root.match(re);
        if (m && m[1]) {
            console.log('ZOE DEBUG extractOurFedIdFromSelectVal: Fed ID do $("#federation-select").val():', m[1]);
            saveOurFedId(m[1]);
            console.log('ZOE: Fed ID guardado do $("#federation-select").val():', m[1]);
            return m[1];
        }
        console.log('ZOE DEBUG extractOurFedIdFromSelectVal: padrão $("#federation-select").val(...) não encontrado');
        return null;
    }

    async function fetchOurFedId() {
        const stored = getOurFedId();
        console.log('ZOE DEBUG fetchOurFedId: stored value =', stored);
        const existing = stored;
        if (existing) {
            console.log('ZOE DEBUG fetchOurFedId: a usar stored ID =', existing, '| URL atual:', window.location.href);
            return existing;
        }
        const sport = detectCurrentSport();
        const url = 'https://www.managerzone.com/?p=federations&changesport=' + sport;
        console.log('ZOE: buscar fed ID via iframe de:', url);
        const ourId = await new Promise((resolve) => {
            const iframe = document.createElement('iframe');
            iframe.style.cssText = 'position:fixed;top:-9999px;left:-9999px;width:1px;height:1px;opacity:0;pointer-events:none;z-index:-1';
            iframe.src = url;
            let resolved = false;
            const done = (id) => {
                if (resolved) return;
                resolved = true;
                clearInterval(poll);
                clearTimeout(timeout);
                iframe.remove();
                resolve(id);
            };
            let pollCount = 0;
            const poll = setInterval(() => {
                pollCount++;
                try {
                    const iframeUrl = iframe.contentWindow.location.href;
                    const hash = iframe.contentWindow.location.hash;
                    console.log('ZOE DEBUG iframe poll #' + pollCount + ': iframe URL =', iframeUrl, '| hash =', hash);
                    const match = hash.match(/fid=(\d+)/);
                    if (match) {
                        console.log('ZOE: Fed ID obtido do hash do iframe (' + sport + '):', match[1]);
                        done(match[1]);
                        return;
                    }
                } catch(e) {
                    console.log('ZOE DEBUG iframe poll #' + pollCount + ': erro ao ler iframe:', e.message);
                }
            }, 300);
            const timeout = setTimeout(() => {
                console.log('ZOE: timeout iframe (8s, ' + pollCount + ' polls), a tentar via GM_xmlhttpRequest...');
                clearInterval(poll);
                GM_xmlhttpRequest({
                    method: 'GET',
                    url: url,
                    onload: (r) => {
                        console.log('ZOE DEBUG GM_xmlhttpRequest: response length =', r.responseText.length);
                        const logoRegex = /pic\.php\?type=federation(?:&amp;|&)fid=(\d+)/i;
                        const m = r.responseText.match(logoRegex);
                        if (m) {
                            console.log('ZOE: Fed ID obtido da logo fallback (' + sport + '):', m[1]);
                            done(m[1]);
                        } else {
                            console.log('ZOE: nenhum ID encontrado no fallback');
                            const hashMatch = r.responseText.match(/[#&]fid=(\d+)/);
                            if (hashMatch) {
                                console.log('ZOE: mas encontrei fid no HTML via regex alternativo:', hashMatch[1]);
                            }
                            done(null);
                        }
                    },
                    onerror: (e) => { console.log('ZOE DEBUG GM_xmlhttpRequest error:', e); done(null); },
                    ontimeout: () => { console.log('ZOE DEBUG GM_xmlhttpRequest timeout'); done(null); }
                });
            }, 8000);
            document.body.appendChild(iframe);
        });
        if (ourId) {
            saveOurFedId(ourId);
            console.log('ZOE: Fed ID guardado (' + sport + '):', ourId);
        }
        return ourId;
    }

    function extractRivalFedId(ourId, html) {
        if (!ourId) return null;
        if (html != null) {
            // parse do rival a partir de HTML (página fetch em background)
            const links = [];
            // Regex mais flexível para capturar qualquer link com fid=
            const re = /<a[^>]*href="[^"]*fid=(\d+)[^"]*"[^>]*>/gi;
            let m;
            while ((m = re.exec(html)) !== null) {
                const fid = m[1];
                if (!links.includes(fid)) links.push(fid);
            }
            console.log('ZOE Clash: extractRivalFedId (html) — fids encontrados:', links);
            const rival = links.find(fid => fid !== String(ourId));
            if (rival) return rival;
            console.log('ZOE Clash: extractRivalFedId (html) — no rival found');
            return null;
        }
        const links = document.querySelectorAll('.clash-standings .fed_link');
        console.log('ZOE Clash: extractRivalFedId — links found:', links.length);
        for (const link of links) {
            const hrefMatch = link.href.match(/fid=(\d+)/);
            console.log('ZOE Clash: extractRivalFedId — link href:', link.href, '| match:', hrefMatch ? hrefMatch[1] : null);
            if (hrefMatch && hrefMatch[1] !== ourId) return hrefMatch[1];
        }
        console.log('ZOE Clash: extractRivalFedId — no rival found');
        return null;
        }

        // Extrai o nome da nossa federação a partir do DOM do clash standings.
        // Se não estiver disponível (ex.: AutoRun noutra página), usa o nome
        // guardado em cache a partir do HTML do calendário.
        function extractOurFedName(ourId, sport) {
            const sp = sport || detectCurrentSport();
            if (!ourId) return getCachedFedName(sp);
            const cachedName = getCachedFedName(sp);
            // O layout móvel só mostra o nome curto ("FFP") na tabela do Clash.
            // Quando já há o nome completo em cache (veio do <title> da página
            // de federações), é esse que fica: devolvê-lo aqui mantém a modal, o
            // log e a coluna "Federação" iguais aos do computador.
            const aceitar = function(name) {
                const n = String(name || '').trim();
                if (!n || isFedPlaceholderName(n)) return '';
                if (cachedName && fedNameLooksShort(n, cachedName)) return cachedName;
                saveCachedFedName(sp, n);
                return n;
            };
            try {
                const links = document.querySelectorAll('.clash-standings .fed_link');
                for (const link of links) {
                    const m = link.href.match(/fid=(\d+)/);
                    if (m && m[1] === String(ourId)) {
                        // O mesmo fid= aparece em links de acção ("Atualizar
                        // lista"); só um nome a sério conta, e os restantes
                        // links com o nosso fid ainda são verificados.
                        const escolhido = aceitar(link.textContent.trim() || (link.getAttribute('title') || '').trim());
                        if (escolhido) return escolhido;
                    }
                }
                const opts = document.querySelectorAll('#federation-select option');
                for (const opt of opts) {
                    if (opt.value === String(ourId)) {
                        const escolhido = aceitar(opt.textContent.trim());
                        if (escolhido) return escolhido;
                    }
                }
            } catch(e) {
                console.log('ZOE: erro ao extrair nome da federação:', e.message);
            }
            return getCachedFedName(sp);
        }

        // Nome da federação a partir do <title> das páginas de federação, que
        // seguem o formato "Federações | Federação Portuguesa de Hóquei - ManagerZone".
        // É o último recurso no AutoRun, onde a página não tem `.clash-standings`.
        function extractFedNameFromTitle(html) {
            if (!html) return '';
            try {
                const m = String(html).match(/<title[^>]*>([\s\S]*?)<\/title>/i);
                if (!m) return '';
                const generic = /^(federa[cç][oõ]es?|federations?|liga|liga das federa[cç][oõ]es|league|calend[aá]rio|in[ií]cio|home|managerzone)$/i;
                let title = m[1]
                    .replace(/&amp;/gi, '&').replace(/&quot;/gi, '"')
                    .replace(/&#0*39;/g, "'").replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
                    .replace(/\s+/g, ' ').trim();
                title = title.replace(/\s*[-–|]\s*ManagerZone\s*$/i, '').trim();
                if (!title) return '';
                const parts = title.split('|');
                const name = parts[parts.length - 1].trim();
                if (!name || generic.test(name) || isFedPlaceholderName(name)) return '';
                return name;
            } catch(e) {
                return '';
            }
        }

        // Extrai o nome de uma federação a partir de HTML (página league,
        // calendário, clash, etc.). Usa primeiro o <select id="federation-select">
        // e depois os links `fed_link` com o fid correspondente.
        function extractFedNameFromHtml(html, fedId) {
            if (!html || !fedId) return '';
            const id = String(fedId);
            const fidRe = new RegExp('fid=' + id + '(?![0-9])');
            try {
                const doc = new DOMParser().parseFromString(html, 'text/html');
                // 1) O painel da federação traz o nome com o rank à frente
                //    — "(#61)FEDERAÇÃO DE FUTEBOL DE PORTUGAL" — e é a fonte
                //    mais fiável (não depende de links com fid=, que incluem
                //    acções como "Deixar Federação").
                // O <title> da página de federações identifica a federação em
                // que estamos ("Federações | FEDERAÇÃO DE FUTEBOL DE PORTUGAL").
                // Serve de desempate: noutras páginas o primeiro .name-score
                // pertencia a um widget ("Ver mais") e ia para a cache como nome.
                const titleName = extractFedNameFromTitle(html);
                const scoreEls = doc.querySelectorAll('.name-score');
                let scoreFallback = '';
                for (const el of scoreEls) {
                    const raw = (el.textContent || '').replace(/\s+/g, ' ').trim();
                    const name = raw.replace(/^\(#\d+\)\s*/, '').trim();
                    if (!name || name.length > 80) continue;
                    if (/^\d+$/.test(name) || /^vs$/i.test(name)) continue;
                    if (isFedPlaceholderName(name)) continue;
                    // Preferência: o candidato que o <title> confirma. Se o
                    // título não disser nada (ou for outro texto), fica o
                    // primeiro nome válido, como antes.
                    if (titleName && fedNamesLookAlike(name, titleName)) return name;
                    if (!scoreFallback) scoreFallback = name;
                }
                if (scoreFallback) return scoreFallback;
                const opts = doc.querySelectorAll('#federation-select option');
                for (const opt of opts) {
                    if (opt.getAttribute('value') === id) {
                        const name = opt.textContent.trim();
                        if (name && !isFedPlaceholderName(name)) return name;
                    }
                }
                const links = doc.querySelectorAll('a[href*="fid="]');
                for (const link of links) {
                    const href = link.getAttribute('href') || '';
                    if (!fidRe.test(href)) continue;
                    const title = (link.getAttribute('title') || '').trim();
                    if (title && !isFedPlaceholderName(title)) return title;
                    const text = (link.textContent || '').trim();
                    if (text && !isFedPlaceholderName(text)) return text;
                }
            } catch(e) {
                console.log('ZOE: erro ao extrair federação do HTML:', e.message);
            }
            // Fallback sem DOMParser (HTML muito grande/malformado).
            const decode = (s) => String(s || '')
                .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
                .replace(/&quot;/g, '"').replace(/&#0*39;/g, "'").trim();
            const optRe = new RegExp('<option[^>]*value=["\']' + id + '["\'][^>]*>([\\s\\S]*?)</option>', 'i');
            // Mesma prioridade no modo sem DOMParser: painel antes dos links.
            const titleName = extractFedNameFromTitle(html);
            const scoreRe = /<div[^>]*class="[^"]*\bname-score\b[^"]*"[^>]*>([\s\S]*?)<\/div>/gi;
            let scoreMatch;
            let scoreFallback = '';
            while ((scoreMatch = scoreRe.exec(html)) !== null) {
                const raw = decode(scoreMatch[1].replace(/<[^>]*>/g, ''));
                const name = raw.replace(/^\(#\d+\)\s*/, '').trim();
                if (!name || name.length > 80) continue;
                if (/^\d+$/.test(name) || /^vs$/i.test(name)) continue;
                if (isFedPlaceholderName(name)) continue;
                if (titleName && fedNamesLookAlike(name, titleName)) return name;
                if (!scoreFallback) scoreFallback = name;
            }
            if (scoreFallback) return scoreFallback;
            const optMatch = html.match(optRe);
            if (optMatch) {
                const name = decode(optMatch[1].replace(/<[^>]*>/g, ''));
                if (name && !isFedPlaceholderName(name)) return name;
            }
            const linkTitleAfter = new RegExp('<a[^>]*fid=' + id + '(?![0-9])[^>]*title=["\']([^"\']+)["\']', 'i');
            const linkTitleBefore = new RegExp('<a[^>]*title=["\']([^"\']+)["\'][^>]*fid=' + id + '(?![0-9])', 'i');
            const linkMatch = html.match(linkTitleAfter) || html.match(linkTitleBefore);
            if (linkMatch) {
                const name = decode(linkMatch[1]);
                if (name && !isFedPlaceholderName(name)) return name;
            }
            const linkTextRe = new RegExp('<a[^>]*fid=' + id + '(?![0-9])[^>]*>([\\s\\S]*?)</a>', 'gi');
            let linkTextMatch;
            while ((linkTextMatch = linkTextRe.exec(html)) !== null) {
                const name = decode(linkTextMatch[1].replace(/<[^>]*>/g, ''));
                if (name && !isFedPlaceholderName(name)) return name;
            }
            // Último recurso: o nome no <title> da página de federação.
            return extractFedNameFromTitle(html);
        }

        // Extrai os fids das federações da tabela #standings (clash-standings)
        function extractStandingsFids(html) {
        const fids = [];
        if (!html) return fids;
        const blockMatch = html.match(/<div id="standings">([\s\S]*?)<\/div>\s*<\/div>/i) || html.match(/id="standings"[\s\S]*?<\/table>/i);
        const block = blockMatch ? blockMatch[0] : html;
        const re = /<a class="fed_link"[^>]*href="[^"]*fid=(\d+)/gi;
        let m;
        while ((m = re.exec(block)) !== null) {
            if (!fids.includes(m[1])) fids.push(m[1]);
        }
        return fids;
    }

    // Vai buscar os fids da tabela #standings de uma página de clash (prev=1 ou atual).
    // O MZ às vezes leva >15s a renderizar esta página; sem repetição, um timeout devolvia
    // uma lista vazia em silêncio e o fallback dava "sem match" (nenhuma imagem).
    // Mesmo esquema do statsxente: timeout de 15s, e uma nova tentativa se não vier nada de útil.
    const STANDINGS_TIMEOUT_MS = 15000;
    const STANDINGS_MAX_ATTEMPTS = 2;

    async function fetchStandingsFids(sport, prev) {
        const label = prev ? 'prev=1' : 'atual';
        let html = '';
        let fids = [];
        let timedOut = false;
        for (let attempt = 1; attempt <= STANDINGS_MAX_ATTEMPTS; attempt++) {
            const url = 'https://www.managerzone.com/?p=federations&sub=clash' + (prev ? '&prev=1' : '') + '&changesport=' + sport + '&_nocache=' + Date.now();
            console.log('ZOE Clash: fallback standings — a buscar ' + label + (attempt > 1 ? ' (tentativa ' + attempt + '/' + STANDINGS_MAX_ATTEMPTS + ')' : '') + ':', url);
            const res = await new Promise((resolve) => {
                GM_xmlhttpRequest({
                    method: 'GET', url: url, timeout: STANDINGS_TIMEOUT_MS,
                    headers: { 'Referer': 'https://www.managerzone.com/?p=federations&sub=clash&changesport=' + sport },
                    onload: (r) => resolve({ html: r.responseText || '', timedOut: false, error: null }),
                    onerror: () => resolve({ html: '', timedOut: false, error: new Error('Erro de rede') }),
                    ontimeout: () => resolve({ html: '', timedOut: true, error: new Error('Timeout após ' + (STANDINGS_TIMEOUT_MS / 1000) + 's') })
                });
            });
            html = res.html;
            timedOut = res.timedOut;
            fids = extractStandingsFids(html);
            if (res.error) {
                console.log('ZOE Clash: fallback standings — ' + label + ' tentativa ' + attempt + '/' + STANDINGS_MAX_ATTEMPTS + ' falhou: ' + res.error.message + ' (length = ' + String(html || '').trim().length + ', fids = ' + fids.length + ')');
            }
            if (fids.length >= 2) {
                console.log('ZOE Clash: fallback standings — fids ' + label + ' =', fids);
                return fids;
            }
            if (attempt < STANDINGS_MAX_ATTEMPTS) {
                console.log('ZOE Clash: fallback standings — ' + label + ' sem fids suficientes (length = ' + String(html || '').trim().length + ', fids = ' + fids.length + ') — a repetir');
            }
        }
        console.log('ZOE Clash: fallback standings — fids ' + label + ' =', fids, timedOut ? '(última tentativa: timeout de ' + (STANDINGS_TIMEOUT_MS / 1000) + 's)' : '');
        return fids;
    }

    // Fallback: determina ourId pela interseção das tabelas #standings (prev=1 ∩ atual).
    // O fid comum às duas páginas é a nossa federação; o outro fid da página atual é o rival.
    async function resolveOurFedIdViaStandings(sport) {
        try {
            const prevFids = await fetchStandingsFids(sport, true);
            const curFids = await fetchStandingsFids(sport, false);
            if (prevFids.length < 2 || curFids.length < 2) {
                console.log('ZOE Clash: fallback standings — insuficientes fids (prev=' + prevFids.length + ', atual=' + curFids.length + ')');
                return null;
            }
            const ourId = prevFids.find(f => curFids.includes(f)) || null;
            if (!ourId) {
                console.log('ZOE Clash: fallback standings — nenhum fid em comum entre prev=1 e atual');
                return null;
            }
            const rivalId = curFids.find(f => f !== ourId) || null;
            console.log('ZOE Clash: fallback standings — ourId =', ourId, '| rivalId =', rivalId);
            return { ourId, rivalId };
        } catch(e) {
            console.error('ZOE Clash: erro no fallback standings:', e.message);
            return null;
        }
    }

    // Último recurso do fallback (lógica da 1.2.6.8): quando as tabelas do Clash não devolvem
    // fids, ler a nossa federação diretamente da página ?p=federations, que existe sempre.
    // O fid está em dois sítios: no seletor ($("#federation-select").val(N)) e na logo
    // da federação (pic.php?type=federation&fid=N).
    const FED_PAGE_TIMEOUT_MS = 12000;
    const FED_PAGE_MAX_ATTEMPTS = 2;

    function extractOurFedIdFromFederationsHtml(html) {
        if (!html) return null;
        // 1) seletor de federações — o MZ inicializa-o com o nosso fid
        const selectRe = /\$\s*\(\s*(?:&quot;|"|')#federation-select(?:&quot;|"|')\s*\)\s*\.val\s*\(\s*(?:&quot;|&#39;|["'])?(\d+)(?:&quot;|&#39;|["'])?\s*\)/;
        const selectMatch = html.match(selectRe);
        if (selectMatch && selectMatch[1]) return selectMatch[1];
        // 2) logo da federação
        const logoMatch = html.match(/pic\.php\?type=federation(?:&amp;|&)fid=(\d+)/i);
        if (logoMatch && logoMatch[1]) return logoMatch[1];
        return null;
    }

    async function fetchOurFedIdFromFederationsPage(sport) {
        const url = 'https://www.managerzone.com/?p=federations&changesport=' + sport + '&_nocache=' + Date.now();
        for (let attempt = 1; attempt <= FED_PAGE_MAX_ATTEMPTS; attempt++) {
            console.log('ZOE Clash: fallback ?p=federations — a buscar a nossa federação' + (attempt > 1 ? ' (tentativa ' + attempt + '/' + FED_PAGE_MAX_ATTEMPTS + ')' : '') + ':', url);
            const res = await new Promise((resolve) => {
                GM_xmlhttpRequest({
                    method: 'GET', url: url, timeout: FED_PAGE_TIMEOUT_MS,
                    headers: { 'Referer': 'https://www.managerzone.com/?p=federations&changesport=' + sport },
                    onload: (r) => resolve({ html: r.responseText || '', error: null }),
                    onerror: () => resolve({ html: '', error: new Error('Erro de rede') }),
                    ontimeout: () => resolve({ html: '', error: new Error('Timeout após ' + (FED_PAGE_TIMEOUT_MS / 1000) + 's') })
                });
            });
            const fid = extractOurFedIdFromFederationsHtml(res.html);
            if (fid) {
                console.log('ZOE Clash: fallback ?p=federations — ourId =', fid, '(length =', String(res.html || '').trim().length + ')');
                return fid;
            }
            console.log('ZOE Clash: fallback ?p=federations — tentativa ' + attempt + '/' + FED_PAGE_MAX_ATTEMPTS + ' sem fid' + (res.error ? ' (' + res.error.message + ')' : '') + ' (length =', String(res.html || '').trim().length + ')');
        }
        return null;
    }

    // --- Federation Data ---

    function getGoogleAppsScriptUrl() {
        return GOOGLE_APPS_SCRIPT_URL;
    }

    async function fetchAuthorizedUsersFromWebApp(sport, fedId) {
        const baseUrl = getGoogleAppsScriptUrl();
        if (!baseUrl) return { users: [], blacklist: [] };
        try {
            let url = baseUrl + (baseUrl.includes('?') ? '&' : '?') + 'sport=' + encodeURIComponent(sport);
            if (fedId) url += '&fedId=' + encodeURIComponent(fedId);
            const text = await new Promise((resolve, reject) => {
                GM_xmlhttpRequest({
                    method: 'GET',
                    url: url,
                    onload: (r) => resolve(r.responseText),
                    onerror: () => reject(new Error('Falha ao buscar utilizadores')),
                    ontimeout: () => reject(new Error('Timeout'))
                });
            });
            return JSON.parse(text);
        } catch(e) {
            console.error('ZOE: Erro ao buscar utilizadores do web app:', e.message);
            return { users: [], blacklist: [] };
        }
    }

    async function postFederationData(fedId, founder, president, sport, username) {
        const baseUrl = getGoogleAppsScriptUrl();
        console.log('ZOE postFedData: baseUrl =', baseUrl, '| fedId =', fedId, '| founder =', founder, '| president =', president, '| sport =', sport, '| username =', username);
        if (!baseUrl) {
            console.log('ZOE: Google Apps Script URL nao configurado, ignorar post de fed data');
            return;
        }
        try {
            const body = JSON.stringify({ fedId: fedId, founder: founder, president: president, sport: sport, username: username });
            console.log('ZOE postFedData: body =', body);
            const resp = await new Promise((resolve, reject) => {
                GM_xmlhttpRequest({
                    method: 'POST',
                    url: baseUrl,
                    headers: { 'Content-Type': 'text/plain' },
                    data: body,
                    onload: (r) => {
                        console.log('ZOE postFedData: HTTP', r.status, '| response =', r.responseText);
                        resolve(r.responseText);
                    },
                    onerror: (e) => {
                        console.error('ZOE postFedData: onerror', e);
                        reject(new Error('Falha ao enviar dados da federação'));
                    },
                    ontimeout: () => {
                        console.error('ZOE postFedData: timeout');
                        reject(new Error('Timeout'));
                    }
                });
            });
            console.log('ZOE: Resposta do web app (postFederationData):', resp);
        } catch(e) {
            console.error('ZOE: Erro ao enviar dados da federação:', e.message);
        }
    }

    async function sendClashDiagnosticLog(payload) {
        const baseUrl = getGoogleAppsScriptUrl();
        if (!baseUrl) return false;
        const body = JSON.stringify(Object.assign({ action: REMOTE_LOG_ACTION }, payload));
        let lastError = null;
        for (let attempt = 1; attempt <= 3; attempt++) {
            try {
                const resp = await new Promise((resolve, reject) => {
                    GM_xmlhttpRequest({
                        method: 'POST',
                        url: baseUrl,
                        headers: { 'Content-Type': 'text/plain' },
                        data: body,
                        timeout: 30000,
                        onload: (r) => resolve(r.responseText || ''),
                        onerror: () => reject(new Error('Falha ao enviar log')),
                        ontimeout: () => reject(new Error('Timeout ao enviar log'))
                    });
                });
                const text = String(resp || '');
                let accepted = false;
                try {
                    const json = JSON.parse(text);
                    accepted = !!(json && (json.ok === true || json.success === true));
                } catch(e) {}
                if (!accepted && /(não encontrada|not found|error|erro)/i.test(text)) {
                    console.warn('ZOE Log: servidor recusou o log — verificar doPost no Apps Script:', text.slice(0, 200));
                    return false;
                }
                console.log('ZOE Log: diagnóstico enviado (' + body.length + ' bytes) — resposta:', text.slice(0, 120));
                return true;
            } catch(e) {
                lastError = e && e.message ? e.message : String(e);
                console.warn('ZOE Log: tentativa ' + attempt + '/3 falhou:', lastError);
                if (attempt < 3) await new Promise(r => setTimeout(r, 2000 * attempt));
            }
        }
        console.warn('ZOE Log: não foi possível enviar diagnóstico após 3 tentativas:', lastError);
        return false;
    }

    // --- Sync (Sheets → outros dispositivos) ---
    // Regista no separador "Sync" da folha o que já foi feito nesta jornada:
    // publicação da tabela no painel (LD? = Não) e Lembrete do Desafio
    // (LD? = Sim). É fire-and-forget: nunca bloqueia nem falha o fluxo.
    const SYNC_ACTION = 'sync';
    // Cache da leitura da aba Sync (45s): o estado muda pouco e a leitura é
    // feita antes da modal do lembrete e quando falta o adversário.
    const SYNC_READ_TTL_MS = 45000;
    const syncStateCache = {};
    // Rival vindo da aba Sync guardado no browser (por desporto): evita ir ao
    // Sheets sempre que a página do Clash abre ou a vista é alternada. Vale
    // enquanto a jornada for a mesma (federação + desporto + jornada + época);
    // o prazo é só uma rede de segurança.
    const SYNC_RIVAL_KEY = 'zoe_sync_rival_';
    const SYNC_RIVAL_TTL_MS = 5 * 24 * 60 * 60 * 1000;

    async function postSyncEvent(ev) {
        const baseUrl = getGoogleAppsScriptUrl();
        if (!baseUrl) return false;
        ev = ev || {};
        const sport = ev.sport || detectCurrentSport();
        const fedId = String(ev.fedId || getOurFedId() || '');
        const payload = {
            action: SYNC_ACTION,
            version: SCRIPT_VERSION,
            timestamp: new Date().toISOString(),
            username: detectCurrentUser() || '',
            sport: sport,
            fedId: fedId,
            fedName: ev.fedName || (typeof extractOurFedName === 'function' ? extractOurFedName(fedId || null, sport) : ''),
            round: (ev.round === undefined || ev.round === null) ? '' : String(ev.round),
            // Aba Sync: Federação Rival = nome da federação adversária da
            // jornada; Rival (U) = username do rival do nosso manager;
            // Rival (E) = equipa desse rival. 'rival' mantém-se para um Apps
            // Script ainda sem as duas colunas (valor de antes: a equipa).
            rivalFed: String(ev.rivalFed || '').trim(),
            rival: ev.rivalE || ev.rival || '',
            rivalU: ev.rivalU || '',
            rivalE: ev.rivalE || ev.rival || '',
            // '' na publicação da tabela: o LD? só é escrito pelo Lembrete do
            // Desafio, para não apagar o que lá está na mesma jornada.
            ld: ev.ld ? 'Sim' : '',
            source: ev.source || (ev.ld ? 'reminder' : 'panel')
        };
        try {
            const resp = await new Promise((resolve, reject) => {
                GM_xmlhttpRequest({
                    method: 'POST',
                    url: baseUrl,
                    headers: { 'Content-Type': 'text/plain' },
                    data: JSON.stringify(payload),
                    timeout: 20000,
                    onload: (r) => resolve(r.responseText || ''),
                    onerror: () => reject(new Error('Falha ao enviar sync')),
                    ontimeout: () => reject(new Error('Timeout ao enviar sync'))
                });
            });
            console.log('ZOE Sync: LD?=' + payload.ld + ' | jornada=' + (payload.round || '?') + ' | fed=' + (payload.fedName || payload.fedId || '?') + ' | resposta: ' + String(resp).slice(0, 160));
            // O que acabámos de escrever passa a ser o estado conhecido.
            delete syncStateCache[sport];
            // Guardar localmente o rival desta jornada: a página do Clash
            // destaca-o sem voltar a ler a aba Sync.
            if (payload.rivalU || payload.rivalE) {
                saveCachedSyncRival(sport, {
                    fedId: fedId,
                    sport: sport,
                    round: payload.round,
                    season: '',
                    rivalU: payload.rivalU,
                    rivalE: payload.rivalE
                });
                // Acabámos de escrever este par na linha desta jornada: passa a
                // ser ele o par em memória (a aba Sync é a fonte do destaque).
                if (payload.rivalU) {
                    try { useSyncClashPair(sport, { rivalU: payload.rivalU, rivalE: payload.rivalE }); } catch(e) {}
                }
            }
            return true;
        } catch(e) {
            console.warn('ZOE Sync: não foi possível registar na aba Sync:', e && e.message ? e.message : e);
            return false;
        }
    }

    /**
     * Lê a linha da nossa federação na aba Sync: { round, rival, ld, fedName }.
     * Cache de 45s; devolve null quando não há linha ou a leitura falha.
     */
    async function fetchSyncState(sport, force) {
        const baseUrl = getGoogleAppsScriptUrl();
        if (!baseUrl) return null;
        const sp = sport || detectCurrentSport();
        const cached = syncStateCache[sp];
        if (!force && cached && (Date.now() - cached.ts) < SYNC_READ_TTL_MS) return cached.data;
        let fedId = String((getFedIdStorage()[sp] || getOurFedId() || '') || '');
        // Noutro dispositivo o ID ainda pode não estar guardado: tenta-se a
        // página (select com uma só opção / links fid=). Sem ele o Sheets não
        // encontra a linha e ficava-se sem destaque.
        if (!fedId) { try { fedId = ourFedIdFromPage() || ''; } catch(e) { fedId = ''; } }
        // Vão também o nome da federação e o utilizador: a linha da Sync é
        // encontrada pelo ID, mas o Apps Script usa o nome/utilizador quando o
        // ID não bate (aparelho novo, ID ainda desconhecido).
        let fedName = '';
        try { fedName = extractOurFedName(fedId, sp) || ''; } catch(e) { fedName = ''; }
        let user = '';
        try { user = detectCurrentUser() || ''; } catch(e) { user = ''; }
        try {
            let url = baseUrl + (baseUrl.includes('?') ? '&' : '?') + 'sync=1&sport=' + encodeURIComponent(sp);
            if (fedId) url += '&fedId=' + encodeURIComponent(fedId);
            if (fedName) url += '&fedName=' + encodeURIComponent(fedName);
            if (user) url += '&user=' + encodeURIComponent(user);
            const text = await new Promise((resolve, reject) => {
                GM_xmlhttpRequest({
                    method: 'GET',
                    url: url,
                    timeout: 15000,
                    onload: (r) => resolve(r.responseText || ''),
                    onerror: () => reject(new Error('Falha ao ler a aba Sync')),
                    ontimeout: () => reject(new Error('Timeout ao ler a aba Sync'))
                });
            });
            const json = JSON.parse(text);
            const data = (json && json.sync) || null;
            syncStateCache[sp] = { ts: Date.now(), data: data };
            console.log('ZOE Sync: estado lido =', data
                ? ('jornada ' + (data.round || '?') + ' | LD?=' + (data.ld || '—') + ' | rival=' + (data.rivalU || data.rival || '—') + ' (' + (data.rivalE || '—') + ')')
                : 'sem linha para esta federação');
            return data;
        } catch(e) {
            console.warn('ZOE Sync: não foi possível ler a aba Sync:', e && e.message ? e.message : e);
            return null;
        }
    }

    /** Adversário da jornada guardado na aba Sync ('' se for de outra jornada). */
    async function getSyncRivalForRound(sport, round) {
        if (round === undefined || round === null || round === '') return '';
        const st = await fetchSyncState(sport);
        if (!st || !st.rival) return '';
        if (String(st.round).trim() !== String(round).trim()) return '';
        return String(st.rival).trim();
    }

    /** true quando a aba Sync diz que o Lembrete do Desafio desta jornada já foi enviado. */
    async function isSyncLdSent(sport, round) {
        if (round === undefined || round === null || round === '') return false;
        // Leitura forçada (ignora a cache de 45s): no disparo do lembrete o outro
        // dispositivo pode ter gravado o LD? poucos segundos antes e um estado
        // em cache mostrava aqui a modal de uma jornada que já tinha LD.
        const st = await fetchSyncState(sport, true);
        if (!st) return false;
        if (String(st.round).trim() !== String(round).trim()) return false;
        return /^sim$/i.test(String(st.ld || '').trim());
    }

    function formatFailureSummary(failures, primaryError) {
        const list = Array.isArray(failures) ? failures : [];
        const parts = list.map(f => {
            const who = f && f.name ? ' [' + f.name + ']' : '';
            return (f && f.stage ? f.stage : 'falha') + ': ' + (f && f.reason ? f.reason : 'sem motivo') + who;
        });
        const errorText = primaryError ? String(primaryError) : '';
        if (errorText && !parts.some(p => p.indexOf(errorText) >= 0)) parts.unshift('erro: ' + errorText);
        return parts.join(' | ').slice(0, 30000);
    }

    function extractFederationUsernames(html) {
        const container = document.createElement('div');
        container.innerHTML = html;
        const strongs = container.querySelectorAll('strong');
        let founder = '';
        let president = '';
        for (const strong of strongs) {
            const label = strong.textContent.trim().toLowerCase();
            if (label.includes('fundad')) {
                const next = strong.parentElement.querySelector('a[href*="p=profile"]');
                if (next) founder = next.textContent.trim();
            }
            if (label.includes('president')) {
                const next = strong.parentElement.querySelector('a[href*="p=profile"]');
                if (next) president = next.textContent.trim();
            }
        }
        console.log('ZOE: extractFederationUsernames — founder:', founder, '| president:', president);
        if (!founder && !president) {
            console.log('ZOE: extractFederationUsernames — WARNING: nenhum label <strong> encontrado. HTML snippet:', html.substring(0, 500));
        }
        return [founder, president];
    }

    // --- Image Upload ---

    function getImgbbKey() { return IMGBB_KEY; }

    /**
 * Mostra um modal de aviso quando o upload da imagem falha.
 * Informa o utilizador e confirma que o log foi enviado para o Sheets.
 */
function showUploadErrorModal(errorMsg) {
    const modalId = 'zoe-upload-error-modal';
    const existing = document.getElementById(modalId);
    if (existing) existing.remove();
    const modal = document.createElement('div');
    modal.id = modalId;
    modal.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.7);z-index:10000002;display:flex;align-items:center;justify-content:center;';
    modal.innerHTML = '<div style=\"background:#1a1a2e;color:#eee;padding:24px;border-radius:12px;width:90%;max-width:480px;font-family:Arial,sans-serif;box-shadow:0 4px 24px rgba(0,0,0,0.8);\">\n' +
        '<div style=\"display:flex;align-items:center;margin-bottom:16px;\"><span style=\"font-size:32px;margin-right:12px;\">⚠️</span><b style=\"font-size:18px\">Upload de Imagem Falhou</b></div>\n' +
        '<p style="font-size:14px;line-height:1.5;margin:0 0 16px;">Não foi possível enviar a imagem para nenhum serviço de upload.</p>' +
        '<div style="display:flex;justify-content:space-between;align-items:center;"><span style="font-size:11px;color:#888;">O log foi enviado para o Sheets automaticamente.</span><button id="zoe-upload-close" style="background:#e94560;color:#fff;border:none;padding:8px 20px;border-radius:6px;cursor:pointer;font-size:13px;">Entendi</button></div>' +
        '</div>';
    document.body.appendChild(modal);
    modal.addEventListener('click', function(e) { if (e.target === modal || e.target.id === 'zoe-upload-close') modal.remove(); });
    console.log('ZOE Upload: modal de erro mostrado ao utilizador');
    return modal;
}

    async function uploadToImgbb(blob, expiration, customFileName) {
        const key = getImgbbKey();
        if (!key) throw new Error('API key do imgbb nao configurada. Abre a config do ZOE e adiciona a key.');
        const albumId = IMGBB_ALBUM_ID;
        const boundary = '----ZOE' + Date.now();
        const fileName = customFileName || 'zoe_clash_' + Date.now() + '.png';
        const encoder = new TextEncoder();
        console.log('ZOE Upload (imgbb): a enviar blob de', blob.size, 'bytes para https://api.imgbb.com/1/upload...');
        const arrayBuffer = await new Promise(resolve => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(reader.result);
            reader.readAsArrayBuffer(blob);
        });
        const parts = [];
        const addText = (t) => { parts.push(encoder.encode(t)); };
        addText('--' + boundary + '\r\nContent-Disposition: form-data; name="key"\r\n\r\n' + key + '\r\n');
        addText('--' + boundary + '\r\nContent-Disposition: form-data; name="album"\r\n\r\n' + albumId + '\r\n');
        if (expiration && expiration !== '0') {
            addText('--' + boundary + '\r\nContent-Disposition: form-data; name="expiration"\r\n\r\n' + expiration + '\r\n');
        }
        addText('--' + boundary + '\r\nContent-Disposition: form-data; name="image"; filename="' + fileName + '"\r\nContent-Type: image/png\r\n\r\n');
        parts.push(new Uint8Array(arrayBuffer));
        addText('\r\n--' + boundary + '--\r\n');
        const totalLen = parts.reduce((s, p) => s + p.byteLength, 0);
        const body = new Uint8Array(totalLen);
        let off = 0;
        for (const p of parts) { body.set(p, off); off += p.byteLength; }
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method: 'POST',
                url: 'https://api.imgbb.com/1/upload',
                // 10s: um upload normal (~700 KB) leva 1-3s. Os 15s eram 5-8x
                // o normal e só faziam esperar mais antes de cair para o catbox.
                timeout: 10000,
                headers: { 'Content-Type': 'multipart/form-data; boundary=' + boundary },
                data: body,
                onload: (resp) => {
                    const text = resp.responseText || '';
                    console.log('ZOE Upload (imgbb): status =', resp.status, 'text =', text.substring(0, 500));
                    try {
                        const json = JSON.parse(text);
                        if (json && (json.success || json.status_code === 200) && json.data && json.data.url) { resolve(json.data.url); return; }
                        if (json && json.error) { reject(new Error('imgbb: ' + json.error.message)); return; }
                    } catch(e) {}
                    reject(new Error('Upload: ' + resp.status + ' ' + (text || 'empty')));
                },
                onerror: () => reject(new Error('Erro de rede')),
                ontimeout: () => reject(new Error('Timeout'))
            });
        });
    }

    // O imgbb está intermitente: depois de falhar, não voltamos a tentar durante
    // 30 min nesta sessão (evita 15s de espera por cada imagem seguinte).
    let _imgbbCooldownUntil = 0;
    const IMGBB_COOLDOWN_MS = 30 * 60 * 1000;

    async function uploadImage(blob, expiration, customFileName) {
        let lastError = '';
        // 1: imgbb (primário, timeout 10s)
        if (Date.now() >= _imgbbCooldownUntil) {
            try {
                return await uploadToImgbb(blob, expiration, customFileName);
            } catch (e) {
                lastError = 'imgbb: ' + e.message;
                _imgbbCooldownUntil = Date.now() + IMGBB_COOLDOWN_MS;
                console.log('ZOE Upload (imgbb): falhou:', e.message, '— ignorado durante 30 min nesta sessão');
            }
        } else {
            lastError = 'imgbb: ignorado (falhou há pouco)';
            console.log('ZOE Upload: imgbb em cooldown, a saltar...');
        }
        // 2: catbox.moe (permanente, sem API key)
        try {
            console.log('ZOE Upload: a tentar catbox.moe...');
            const url = await uploadToCatbox(blob, customFileName);
            if (url) {
                console.log('ZOE Upload (catbox): sucesso =', url);
                return url;
            }
        } catch (e) {
            lastError += ' | catbox: ' + e.message;
            console.log('ZOE Upload (catbox): falhou:', e.message);
        }
        // 3: pomf.lain.la (permanente, sem API key)
        try {
            console.log('ZOE Upload: catbox falhou, a tentar pomf.lain.la...');
            const url = await uploadToPomf(blob, customFileName);
            if (url) {
                console.log('ZOE Upload (pomf): sucesso =', url);
                return url;
            }
        } catch (e) {
            lastError += ' | pomf: ' + e.message;
            console.log('ZOE Upload (pomf): falhou:', e.message);
        }
        throw new Error('Upload falhou em todos os serviços: ' + lastError);
    }

    /**
 * Upload de fallback para catbox.moe (permanente, sem API key).
 * API: POST https://catbox.moe/user/api.php
 * Formato: multipart/form-data com reqtype=fileupload e fileToUpload.
 * Resposta: texto puro com o URL da imagem.
 */
    async function uploadToCatbox(blob, customFileName) {
    const fileName = customFileName || ('zoe_clash_' + Date.now() + '.png');
    console.log('ZOE Upload (catbox): DEBUG START | blob.size:', blob.size, '| blob.type:', blob.type);

    const form = new FormData();
    form.append('reqtype', 'fileupload');
    form.append('fileToUpload', blob, fileName);

    return new Promise((resolve, reject) => {
        let settled = false;
        GM_xmlhttpRequest({
            method: 'POST',
            url: 'https://catbox.moe/user/api.php',
            timeout: 15000,
            data: form,
            onload: (resp) => {
                if (settled) return;
                settled = true;
                const text = String(resp.responseText || '').trim();
                console.log('ZOE Upload (catbox): DONE — status:', resp.status, '| body.len:', text.length, '| body.preview:', JSON.stringify(text.substring(0, 200)));
                if (resp.status === 200 && /^https?:\/\//.test(text)) {
                    resolve(text);
                    return;
                }
                reject(new Error('catbox: ' + resp.status + ' ' + (text || 'empty')));
            },
            onerror: () => { if (!settled) { settled = true; reject(new Error('catbox: Erro de rede')); } },
            ontimeout: () => { if (!settled) { settled = true; reject(new Error('catbox: Timeout')); } }
        });
    });
}

    /**
 * Upload de fallback para pomf.lain.la (permanente, sem API key).
 * API: POST https://pomf.lain.la/upload.php
 * Formato: multipart/form-data com o campo files[].
 * Resposta: JSON { success: true, files: [{ url: "..." }] }.
 */
    async function uploadToPomf(blob, customFileName) {
    const fileName = customFileName || ('zoe_clash_' + Date.now() + '.png');
    console.log('ZOE Upload (pomf): DEBUG START | blob.size:', blob.size, '| blob.type:', blob.type);

    const form = new FormData();
    form.append('files[]', blob, fileName);

    return new Promise((resolve, reject) => {
        let settled = false;
        GM_xmlhttpRequest({
            method: 'POST',
            url: 'https://pomf.lain.la/upload.php',
            timeout: 15000,
            data: form,
            onload: (resp) => {
                if (settled) return;
                settled = true;
                const text = String(resp.responseText || '');
                console.log('ZOE Upload (pomf): DONE — status:', resp.status, '| body.len:', text.length, '| body.preview:', JSON.stringify(text.substring(0, 300)));
                try {
                    const json = JSON.parse(text);
                    if (json && json.success && json.files && json.files[0] && json.files[0].url) {
                        resolve(json.files[0].url);
                        return;
                    }
                } catch (e) {}
                reject(new Error('pomf: ' + resp.status + ' ' + (text || 'empty')));
            },
            onerror: () => { if (!settled) { settled = true; reject(new Error('pomf: Erro de rede')); } },
            ontimeout: () => { if (!settled) { settled = true; reject(new Error('pomf: Timeout')); } }
        });
    });
}

    // --- File Naming ---

    function buildClashFileName(clashSettings) {
        const now = new Date();
        const hh = String(now.getHours()).padStart(2, '0');
        const mm = String(now.getMinutes()).padStart(2, '0');
        const dd = now.getDate();
        const mo = now.getMonth() + 1;
        const yy = String(now.getFullYear()).slice(-2);
        const typeMap = { elo: 'ELO', best: 'BEST', offer: 'SE' };
        const type = typeMap[clashSettings.clashType] || clashSettings.clashType;
        const teams = clashSettings.clashType === 'offer' ? '_' + clashSettings.teamsOffered : '';
        const cols = [];
        if (clashSettings.showTeams) cols.push(1);
        if (clashSettings.showElo) cols.push(2);
        if (clashSettings.showLmv) cols.push(3);
        if (clashSettings.showStats) cols.push(4);
        const colsStr = cols.length > 0 ? '_' + cols.join('.') + '_' : '_';
        const width = clashSettings.tableWidth;
        const sizeMap = { small: 'P', normal: 'N', large: 'G', xlarge: 'MG', xxlarge: 'E' };
        const size = sizeMap[clashSettings.imgSize] || clashSettings.imgSize;
        const expMap = { 604800: '1w', 1209600: '2w', 1814400: '3w', 2592000: '1m', 5184000: '2m', 7776000: '3m', 15552000: '6m' };
        const expiry = expMap[clashSettings.imgExpiration] || clashSettings.imgExpiration;
        const scale = clashSettings.imgScale || 1;
        return 'clash_' + hh + '.' + mm + '_' + dd + '.' + mo + '.' + yy + '_' + type + teams + colsStr + width + '_' + size + '_' + scale + 'x_' + expiry + '.png';
    }

    // --- Stats Card (*image_stats*) ---

    function fetchDivisionTable(sport, level, div) {
        return new Promise((resolve, reject) => {
            // A classificação da Liga das Federações (onde está o PdD) é carregada
            // pelo endpoint AJAX. A página normal (?p=federations&sub=league...)
            // devolve apenas o esqueleto e deixava o PdD sempre em falta.
            const params = ['p=federations', 'sub=league'];
            if (level && div && level !== 'null' && div !== 'null') {
                params.push('level=' + encodeURIComponent(level));
                params.push('div=' + encodeURIComponent(div));
            }
            params.push('sport=' + encodeURIComponent(sport || 'soccer'));
            const url = 'https://www.managerzone.com/ajax.php?' + params.join('&');
            console.log('ZOE Clash: division URL via AJAX:', url);
            GM_xmlhttpRequest({
                method: 'GET', url: url,
                onload: (r) => { console.log('ZOE Clash: division page AJAX loaded, status:', r.status, 'length:', r.responseText.length); resolve(r.responseText); },
                onerror: () => reject(new Error('Falha ao carregar tabela da divisão (AJAX)')),
                ontimeout: () => reject(new Error('Timeout na tabela da divisão (AJAX)'))
            });
        });
    }

    // Converte os números do statsxente para Number.
    // ELO: "1508,64", "1.508,64" ou "1508.64" (vírgula/ponto decimal).
    // LMV/PdD: inteiros com separadores de milhares ("11.921.860", "11 921 860").
    function parseStatsElo(text) {
        let s = String(text == null ? '' : text).replace(/\u00a0/g, '').replace(/\s+/g, '').trim();
        if (!s) return null;
        const lastComma = s.lastIndexOf(',');
        const lastDot = s.lastIndexOf('.');
        if (lastComma >= 0 && lastDot >= 0) {
            if (lastComma > lastDot) s = s.replace(/\./g, '').replace(/,/g, '.');
            else s = s.replace(/,/g, '');
        } else if (lastComma >= 0) {
            s = s.replace(/,/g, '.');
        }
        const n = parseFloat(s);
        return Number.isFinite(n) ? n : null;
    }

    function parseStatsInteger(text) {
        const s = String(text == null ? '' : text).replace(/[^\d-]/g, '');
        if (!s) return null;
        const n = parseInt(s, 10);
        return Number.isFinite(n) ? n : null;
    }

    function extractPdDFromDivision(html, fedId) {
        const doc = new DOMParser().parseFromString(html, 'text/html');
        const rows = doc.querySelectorAll('table.nice_table tr');
        const targetFedId = String(fedId == null ? '' : fedId).trim();
        for (const row of rows) {
            const links = Array.from(row.querySelectorAll('a.fed_link'));
            const link = links.find(a => {
                const m = (a.getAttribute('href') || '').match(/[?&]fid=(\d+)/);
                return m && m[1] === targetFedId;
            });
            if (link) {
                const cells = row.querySelectorAll('td');
                if (cells.length >= 6) {
                    const pdd = parseStatsInteger(cells[5].textContent);
                    if (pdd != null) return pdd;
                }
            }
        }
        console.warn('ZOE Clash: PdD não encontrado para fid=' + fedId + ' na tabela da Liga das Federações');
        return null;
    }

    // Lê a tabela do statsxente em pares: ELO/LMV da nossa equipa e do adversário.
    // As colunas são fixas na tabela show444:
    // 5 = ELO Equipa, 6 = ELO Adversário, 8 = LMV Equipa, 9 = LMV Adversário.
    function extractClashTeamsData(tableHtml) {
        const doc = new DOMParser().parseFromString(tableHtml, 'text/html');
        const rows = doc.querySelectorAll('tr');
        const ourTeams = [];
        const rivalTeams = [];
        let skipped = 0;
        let firstSample = null;
        for (const row of rows) {
            const teamNameEl = row.querySelector('.name_team');
            const rivalNameEl = row.querySelector('.name_rival');
            if (!teamNameEl || !rivalNameEl) continue;
            const cells = row.querySelectorAll('td');
            if (!firstSample) firstSample = Array.from(cells).map(c => (c.textContent || '').replace(/\s+/g, ' ').trim());
            if (cells.length < 10) { skipped++; continue; }
            const ourElo = parseStatsElo(cells[5].textContent);
            const rivalElo = parseStatsElo(cells[6].textContent);
            const ourLmv = parseStatsInteger(cells[8].textContent);
            const rivalLmv = parseStatsInteger(cells[9].textContent);
            if (ourElo == null || rivalElo == null || ourLmv == null || rivalLmv == null) {
                skipped++;
                continue;
            }
            ourTeams.push({ name: (teamNameEl.textContent || '').trim(), elo: ourElo, lmv: ourLmv });
            rivalTeams.push({ name: (rivalNameEl.textContent || '').trim(), elo: rivalElo, lmv: rivalLmv });
        }
        if (ourTeams.length === 0) {
            console.warn('ZOE Clash: stats — nenhuma equipa lida da tabela statsxente. Células da 1.ª linha:', JSON.stringify(firstSample));
        } else if (skipped > 0) {
            console.warn('ZOE Clash: stats — linhas ignoradas na tabela statsxente:', skipped);
        }
        return { ourTeams: ourTeams, rivalTeams: rivalTeams, skipped: skipped, firstSample: firstSample };
    }

    // Pares "nosso jogador ↔ adversário" que o matcher do statsxente atribui
    // nesta jornada. Na tabela show444 as colunas são fixas:
    //   0 = Utilizador (escondida), 1 = Time, 3 = Rival, 4 = Utilizador rival
    //   (escondida), 5.. = ELO/LMV.
    // O utilizador é o que permite saber qual dos pares é o nosso — o nome da
    // equipa sozinho não chega (o script só conhece o username da sessão).
    function extractClashPairs(tableHtml) {
        const pairs = [];
        if (!tableHtml) return pairs;
        let doc;
        try { doc = new DOMParser().parseFromString(tableHtml, 'text/html'); } catch(e) { return pairs; }
        let rows;
        try { rows = doc.querySelectorAll('tr'); } catch(e) { return pairs; }
        for (const row of rows) {
            let teamEl = null;
            let rivalEl = null;
            try {
                teamEl = row.querySelector('.name_team');
                rivalEl = row.querySelector('.name_rival');
            } catch(e) { continue; }
            if (!teamEl || !rivalEl) continue;
            const clean = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
            const team = clean(teamEl.textContent);
            const rival = clean(rivalEl.textContent);
            if (!team || !rival) continue;
            const cells = row.querySelectorAll('td');
            const cell = (i) => (cells[i] ? clean(cells[i].textContent) : '');
            pairs.push({ user: cell(0), team: team, rival: rival, rivalUser: cell(4) });
        }
        return pairs;
    }

    /**
     * Adversário do utilizador nesta jornada, a partir dos pares da tabela do
     * statsxente: o par cujo utilizador é o da sessão. Devolve
     * { user, team } — user é o username do rival (coluna Rival (U)) e team a
     * equipa desse rival (coluna Rival (E)). O nome da federação adversária (o
     * que o calendário dá) não serve aqui: o separador Sync guarda o adversário
     * de cada manager, não a federação contra a qual a federação joga. Ambos os
     * campos vazios quando o nosso par não está na tabela.
     */
    function extractMyClashOpponentPair(tableHtml, username) {
        const vazio = { user: '', team: '' };
        const who = String(username || '').trim().toLowerCase();
        if (!who || !tableHtml) return vazio;
        let pairs;
        try { pairs = extractClashPairs(tableHtml); } catch(e) { return vazio; }
        if (!pairs || !pairs.length) return vazio;
        const pair = pairs.find(p => String(p.user || '').trim().toLowerCase() === who);
        if (!pair) return vazio;
        return {
            user: String(pair.rivalUser || '').trim(),
            team: String(pair.rival || '').trim()
        };
    }

    // Pesos dinâmicos da probabilidade por jornada.
    // - Jornada 1: ainda não existe PdD -> 75% ELO / 25% LMV / 0% PdD.
    // - Rampa linear até à jornada 4, onde estabiliza em 4:2:1
    //   (PdD 57.14% / ELO 28.57% / LMV 14.29%).
    // - O PdD é pouco fiável nas primeiras jornadas (poucos confrontos e
    //   calendário enviesado), por isso ganha peso à medida que a amostra cresce.
    // Sem jornada conhecida, assume-se o regime final (4:2:1).
    function getProbabilityWeights(round) {
        const roundNum = Number(round);
        const t = Number.isFinite(roundNum) && roundNum > 0
            ? Math.max(0, Math.min(1, (roundNum - 1) / 3))
            : 1;
        const pdd = (4 / 7) * t;
        const lmv = 0.25 + (1 / 7 - 0.25) * t;
        const elo = 1 - pdd - lmv;
        return { elo: elo, lmv: lmv, pdd: pdd };
    }

    function formatProbability(v) {
        const n = Number(v);
        return (Number.isFinite(n) ? n : 0).toFixed(2).replace('.', ',');
    }

    // Correção de escala da probabilidade.
    // O modelo (média ponderada de ELO, LMV e PdD) produz valores demasiado
    // comprimidos: 80% dos confrontos caem entre 44% e 58%. Sem correção,
    // "Muito fácil" e "Muito difícil" quase nunca aparecem (1 e 4 vezes em 240)
    // e "Média" apanha 61% dos casos, ficando a etiqueta sem utilidade.
    // A transformação é simétrica em torno de 50%: 50% continua 50% e "Média"
    // continua a ser o centro. Só alarga o que o modelo já sabe, nunca inverte
    // a ordem (mais probabilidade = sempre mais fácil).
    //   k=2 -> distribuição das etiquetas passa a ~8% / 30% / 34% / 19% / 9%.
    // Os dados admitem k até ~4, mas esse valor está inflacionado porque o ELO
    // usado na calibração é o de fim de época e já conhece os resultados.
    // k=2 é deliberadamente prudente.
    const PROBABILITY_STRETCH = 2;
    function calibrateProbability(score01) {
        const p = Math.max(1e-6, Math.min(1 - 1e-6, Number(score01)));
        const logit = Math.log(p / (1 - p));
        return 1 / (1 + Math.exp(-PROBABILITY_STRETCH * logit));
    }

    function calculateCombinedScore(ourTeams, rivalTeams, ourPdD, rivalPdD, round) {
        // Somar primeiro os valores de cada federação (federação vs federação),
        // em vez de fazer a média gestor a gestor.
        const ourEloSum = ourTeams.reduce((s, t) => s + t.elo, 0);
        const rivalEloSum = rivalTeams.reduce((s, t) => s + t.elo, 0);
        const ourLmvSum = ourTeams.reduce((s, t) => s + t.lmv, 0);
        const rivalLmvSum = rivalTeams.reduce((s, t) => s + t.lmv, 0);
        const comparisons = Math.max(ourTeams.length, rivalTeams.length, 1);
        const hasTeams = ourTeams.length > 0 && rivalTeams.length > 0;
        // A diferença de ELO é normalizada pelo n.º de confrontos para manter
        // a escala antiga (600 pontos de ELO ~ 100% de vantagem).
        const eloFactor = hasTeams
            ? Math.max(0, Math.min(1, 0.5 + (ourEloSum - rivalEloSum) / (600 * comparisons)))
            : 0.5;
        const lmvFactor = hasTeams && (ourLmvSum + rivalLmvSum) > 0
            ? Math.max(0, Math.min(1, ourLmvSum / (ourLmvSum + rivalLmvSum)))
            : 0.5;
        const hasPdD = Number.isFinite(ourPdD) && Number.isFinite(rivalPdD) && ourPdD > 0 && rivalPdD > 0;
        // Se um dos PdD estiver em falta, usa-se um fator neutro (50%) em vez
        // de comparar o valor real contra o fallback 150 (que falseava o resultado).
        const pddFactor = hasPdD
            ? Math.max(0, Math.min(1, ourPdD / (ourPdD + rivalPdD)))
            : 0.5;
        const weights = getProbabilityWeights(round);
        const score = (eloFactor * weights.elo + lmvFactor * weights.lmv + pddFactor * weights.pdd);
        // Valor "em bruto" do modelo (0-100) e valor corrigido para apresentação.
        const rawProbability = Math.round(score * 10000) / 100;
        const probability = Math.round(calibrateProbability(score) * 10000) / 100;
        let difficulty;
        if (probability >= 70) difficulty = 'Muito fácil';
        else if (probability >= 58) difficulty = 'Fácil';
        else if (probability >= 45) difficulty = 'Média';
        else if (probability >= 32) difficulty = 'Difícil';
        else difficulty = 'Muito difícil';
        let diffColor;
        // Cores por nível de dificuldade. A mesma cor é usada na probabilidade
        // e na etiqueta, para a associação ser imediata.
        //
        // A paleta foi escolhida para o fundo do cabeçalho do statsxente
        // (verde escuro #246355). Os tons escuros originais (#2e7d32 e #b71c1c)
        // ficavam com contraste ~1.1:1 — praticamente invisíveis. Estes tons
        // mantêm a ordem semântica (verde = favorável, vermelho = desfavorável)
        // mas com contraste suficiente para se lerem:
        //   muito fácil -> verde-menta vivo   (4.9:1)
        //   fácil       -> verde claro         (4.2:1)
        //   média       -> amarelo puro        (6.5:1)
        //   difícil     -> salmão claro        (3.8:1)
        //   muito difícil -> vermelho vivo     (2.2:1)
        if (probability >= 70) diffColor = '#69f0ae';
        else if (probability >= 58) diffColor = '#aed581';
        else if (probability >= 45) diffColor = '#ffff00';
        else if (probability >= 32) diffColor = '#ffab91';
        else diffColor = '#ff5252';
        return {
            probability: probability,
            rawProbability: rawProbability,
            difficulty: difficulty,
            diffColor: diffColor,
            ourEloSum: ourEloSum,
            rivalEloSum: rivalEloSum,
            ourLmvSum: ourLmvSum,
            rivalLmvSum: rivalLmvSum,
            ourAvgElo: ourTeams.length ? Math.round(ourEloSum / ourTeams.length) : null,
            rivalAvgElo: rivalTeams.length ? Math.round(rivalEloSum / rivalTeams.length) : null,
            ourAvgLmv: ourTeams.length ? (ourLmvSum / ourTeams.length).toFixed(1) : null,
            rivalAvgLmv: rivalTeams.length ? (rivalLmvSum / rivalTeams.length).toFixed(1) : null,
            ourPdD: hasPdD ? ourPdD : null,
            rivalPdD: hasPdD ? rivalPdD : null,
            ourCount: ourTeams.length,
            rivalCount: rivalTeams.length,
            hasPdD: hasPdD,
            eloFactor: Number((eloFactor * 100).toFixed(2)),
            lmvFactor: Number((lmvFactor * 100).toFixed(2)),
            pddFactor: Number((pddFactor * 100).toFixed(2)),
            round: Number.isFinite(Number(round)) && Number(round) > 0 ? Number(round) : null,
            weights: {
                elo: Number((weights.elo * 100).toFixed(2)),
                lmv: Number((weights.lmv * 100).toFixed(2)),
                pdd: Number((weights.pdd * 100).toFixed(2))
            }
        };
    }

    // Cores do cabeçalho do cartão de estatísticas.
    // O fundo do cabeçalho no site é verde escuro (#246355): as etiquetas vão a
    // branco (contraste 7:1) e os valores a amarelo (6.5:1) ou à cor de
    // dificuldade, nunca a azul (que desaparecia no verde).
    const STATS_LABEL_COLOR = '#ffffff';
    const STATS_RIVAL_COLOR = '#ffff00';
    const STATS_ROUND_COLOR = '#ffff00';

    // Cabeçalho do cartão de estatísticas.
    // Uma única célula a ocupar a largura toda da tabela (em vez de três grupos
    // de colunas). Fica só na primeira linha:
    //   Jornada: x/11 | Rival: <nome> | Probabilidade de vitória: xx,xx% | Dificuldade: <nível>
    // As etiquetas são brancas; só o valor de cada uma leva cor. A probabilidade
    // e a dificuldade partilham a mesma cor, definida pelo nível de dificuldade.
    function generateStatsHeaderHTML(rivalName, stats, colCount, totalRounds) {
        const escH = (v) => String(v == null ? '' : v)
            .split('&').join('&amp;')
            .split('<').join('&lt;')
            .split('>').join('&gt;')
            .split('"').join('&quot;');
        const label = (text) => '<span style="color:' + STATS_LABEL_COLOR + '">' + text + '</span>';
        const rival = String(rivalName == null ? '' : rivalName).trim();
        const diffColor = (stats && stats.diffColor) ? stats.diffColor : '#ffffff';
        const difficulty = (stats && stats.difficulty) ? stats.difficulty : '';
        const probability = formatProbability(stats ? stats.probability : 0);
        const total = Math.max(1, parseInt(totalRounds, 10) || 11);
        const roundValue = Number(stats && stats.round);
        const round = Number.isFinite(roundValue) && roundValue > 0 ? String(Math.floor(roundValue)) : '?';
        const sep = '<span style="color:#bdbdbd">&nbsp;&nbsp;|&nbsp;&nbsp;</span>';
        const parts = [];
        // Jornada: só o número da jornada leva amarelo; o resto fica branco.
        parts.push(label('Jornada: ')
            + '<span style="color:' + STATS_ROUND_COLOR + '">' + round + '</span>'
            + label('/' + total));
        if (rival) {
            parts.push(label('Rival: ')
                + '<span style="color:' + STATS_RIVAL_COLOR + '">' + escH(rival) + '</span>');
        }
        parts.push(label('Probabilidade de vitória: ')
            + '<span style="color:' + diffColor + '">' + probability + '%</span>');
        parts.push(label('Dificuldade: ')
            + '<span style="color:' + diffColor + '">' + escH(difficulty) + '</span>');
        const span = Math.max(1, parseInt(colCount, 10) || 12);
        return '<tr class="zoe-stats-header"><th colspan="' + span + '" align="center" '
            + 'style="font-weight:bold;padding:4px 2px;line-height:1.35">'
            + parts.join(sep) + '</th></tr>';
    }

    // --- Linha de totais do statsxente (só na imagem *image_stats*) ---

    // Número de uma célula do statsxente: "1508,64", "1.508,64",
    // "11 921 860", "11<nbsp>921<nbsp>860", "-95,92". Devolve null quando não
    // é um número (cabeçalho, "VS", célula vazia).
    function clashParseCellNumber(value) {
        let s = String(value == null ? '' : value).replace(/[\s\u00a0\u202f]/g, '');
        if (!s) return null;
        if (/^-?\d{1,3}(\.\d{3})+(,\d+)?$/.test(s)) {
            s = s.replace(/\./g, '').replace(',', '.');      // 1.508,64
        } else if (/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) {
            s = s.replace(/,/g, '');                        // 1,508.64
        } else {
            s = s.replace(',', '.');
        }
        const n = Number(s);
        return Number.isFinite(n) ? n : null;
    }

    // 21729.42 -> "21 729" (total sem decimais, arredondado ao inteiro).
    function clashFormatEloTotal(n) {
        const neg = n < 0;
        const intPart = String(Math.round(Math.abs(n))).replace(/\B(?=(\d{3})+(?!\d))/g, '\u00a0');
        return (neg ? '-' : '') + intPart;
    }

    // 180197658 -> "180 197 658" (o site escreve o LMV sem decimais).
    function clashFormatLmvTotal(n) {
        const neg = n < 0;
        const intPart = String(Math.round(Math.abs(n))).replace(/\B(?=(\d{3})+(?!\d))/g, '\u00a0');
        return (neg ? '-' : '') + intPart;
    }

    // Uma célula está escondida? O site esconde as colunas de utilizador com
    // style="display:none" e o próprio script esconde outras (opções e modo
    // "mostrar utilizadores"). Uma célula display:none sai da grelha da tabela,
    // por isso a linha TOTAL tem de esconder exatamente as mesmas — senão os
    // valores ficam desalinhados em relação às colunas.
    function clashCellHidden(cell) {
        if (!cell) return false;
        try {
            if (cell.style && cell.style.display === 'none') return true;
            if (window.getComputedStyle) {
                const cs = window.getComputedStyle(cell);
                if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return true;
            }
        } catch(e) {}
        return false;
    }

    // Soma as colunas ELO (5, 6, 7) e LMV (8, 9) de todos os confrontos e
    // acrescenta uma última linha à tabela show444. Só é chamada no caminho da
    // imagem *image_stats* — a imagem *image* (sem cabeçalho) não leva totais.
    // A linha copia a visibilidade das colunas das linhas de confronto e põe
    // "TOTAL" na coluna do "VS", entre Time e Rival.
    function appendClashTotalsRow(table, hiddenColumns) {
        if (!table || !table.querySelector) return false;
        let body = null;
        try { body = table.querySelector('tbody') || table; } catch(e) { return false; }
        // Se a imagem for regenerada, a linha antiga sai primeiro (não somar
        // os totais antigos nem duplicar a linha).
        try {
            const previous = body.querySelector('tr.zoe-totals-row');
            if (previous && previous.parentNode) previous.parentNode.removeChild(previous);
        } catch(e) {}
        const hidden = Array.isArray(hiddenColumns) ? hiddenColumns : [];
        const numericCols = [5, 6, 7, 8, 9];
        const sums = {};
        let matchRows = 0;
        let sampleCells = null;
        try {
            body.querySelectorAll('tr').forEach(tr => {
                if (tr.classList && tr.classList.contains('zoe-totals-row')) return;
                const cells = tr.querySelectorAll('td');
                // Linhas de confronto têm 12 células e ELO na 6.ª; o cabeçalho
                // (uma célula com colspan) e as linhas de texto ficam de fora.
                if (cells.length < 10) return;
                if (clashParseCellNumber(cells[5].textContent) == null) return;
                if (!sampleCells) sampleCells = cells;
                matchRows++;
                numericCols.forEach(idx => {
                    const value = clashParseCellNumber(cells[idx] ? cells[idx].textContent : '');
                    if (value != null) sums[idx] = (sums[idx] || 0) + value;
                });
            });
        } catch(e) { return false; }
        if (!matchRows) return false;
        const tr = document.createElement('tr');
        tr.className = 'zoe-totals-row';
        const cellCss = 'font-weight:bold;border-top:2px solid #777;background:#ececec;padding:4px 2px';
        for (let i = 0; i < 12; i++) {
            const td = document.createElement('td');
            td.style.cssText = cellCss;
            td.setAttribute('align', 'center');
            if (i === 2) {
                // Coluna do "VS": fica entre o Time e o Rival.
                td.textContent = 'TOTAL';
            } else if (sums[i] != null) {
                td.textContent = (i >= 8) ? clashFormatLmvTotal(sums[i]) : clashFormatEloTotal(sums[i]);
            }
            if (hidden.indexOf(i) >= 0 || clashCellHidden(sampleCells && sampleCells[i])) {
                td.style.display = 'none';
            }
            tr.appendChild(td);
        }
        body.appendChild(tr);
        return true;
    }

    // --- Guestbook ---

    function extractClashPageInfo(html) {
        const info = { round: '', season: '', division: '' };
        let text = '';
        let divLink = null;

        if (html) {
            // Parse do HTML fornecido (background)
            const tempDiv = document.createElement('div');
            tempDiv.innerHTML = html;
            const seasonEl = tempDiv.querySelector('.top-pane__season');
            if (seasonEl) {
                text = seasonEl.textContent || '';
                divLink = seasonEl.querySelector('a[title*="ivis"]');
            }
        } else {
            // Parse da página atual (fallback)
            const el = document.querySelector('.top-pane__season');
            if (!el) return info;
            text = el.textContent || '';
            divLink = el.querySelector('a[title*="ivis"]');
        }

        if (!text) return info;

        const roundMatch = text.match(/Jornada\s+(\d+)/i);
        if (roundMatch) info.round = roundMatch[1];
        const seasonMatch = text.match(/[ÉE]poca\s+([\d.]+)/i);
        if (seasonMatch) info.season = seasonMatch[1];
        if (divLink) {
            console.log('ZOE Clash: divLink.title =', JSON.stringify(divLink.title || ''));
            // Try number after "ivis" (e.g., "Divisão 1.1")
            const divMatch = divLink.title.match(/ivis[^]*?\s+([\d.]+)/i);
            if (divMatch) info.division = divMatch[1];
            // Try number before "ivis" (e.g., "1.1º Divisão")
            if (!info.division) {
                const preMatch = divLink.title.match(/([\d.]+)[ªº°]?[^"']*ivis/i);
                if (preMatch) info.division = preMatch[1];
            }
            // FIX: If no number found, use full title text (e.g., "Elite Division")
            if (!info.division) {
                info.division = (divLink.title || divLink.textContent || '').trim();
                console.log('ZOE Clash: divisão (divLink nome completo) =', JSON.stringify(info.division));
            }
            console.log('ZOE Clash: divisão (divLink) =', JSON.stringify(info.division));
        } else {
            console.log('ZOE Clash: divLink não encontrado, a tentar texto completo:', JSON.stringify(text));
            const divMatch = text.match(/Division\s+([\d.]+)/i);
            if (divMatch) info.division = divMatch[1];
            // Also try Portuguese "Divisão" with number before
            if (!info.division) {
                const preMatch = text.match(/([\d.]+)[ªº°]?[^"']*ivis/i);
                if (preMatch) info.division = preMatch[1];
            }
            console.log('ZOE Clash: divisão (texto) =', JSON.stringify(info.division));
        }
        console.log('ZOE Clash: pageInfo =', JSON.stringify(info));
        return info;
    }

    function showConfirmDialog(message, bottom) {
        return new Promise(resolve => {
            const overlay = document.createElement('div');
            overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.5);z-index:9999999;display:flex;align-items:' + (bottom ? 'flex-end' : 'center') + ';justify-content:center;padding:20px';
            const box = document.createElement('div');
            box.style.cssText = 'background:#1a1a2e;border:1px solid #555;border-radius:10px;padding:24px 32px;min-width:400px;text-align:center;box-shadow:0 8px 32px rgba(0,0,0,0.6);z-index:10000000';
            box.innerHTML = '<div style="font-size:15px;color:#eee;margin-bottom:20px">' + message + '</div>';
            const btnYes = document.createElement('button');
            btnYes.textContent = t('yes');
            btnYes.style.cssText = 'background:#00c853;color:#fff;border:none;padding:8px 28px;border-radius:5px;cursor:pointer;font-size:14px;margin-right:12px';
            btnYes.onclick = () => { overlay.remove(); resolve(true); };
            const btnNo = document.createElement('button');
            btnNo.textContent = t('no');
            btnNo.style.cssText = 'background:#f44336;color:#fff;border:none;padding:8px 28px;border-radius:5px;cursor:pointer;font-size:14px';
            btnNo.onclick = () => { overlay.remove(); resolve(false); };
            overlay.onclick = (e) => { if (e.target === overlay) { overlay.remove(); resolve(false); } };
            box.appendChild(btnYes);
            box.appendChild(btnNo);
            overlay.appendChild(box);
            document.body.appendChild(overlay);
        });
    }

    // Pré-visualização da mensagem do painel: mostra o texto final (já com a
    // jornada, a imagem e a URL) tal como vai aparecer publicado — [img]url[/img]
    // passa a ser a imagem e a URL fica clicável. Usada pelo botão
    // "Pré-Vizualização" da caixa "Confirmar mensagem antes de publicar".
    function showGuestbookMessagePreview(text, accent) {
        const color = accent || '#4caf50';
        const overlay = document.createElement('div');
        overlay.id = 'zoe-gb-preview';
        overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;z-index:10000010;background:rgba(0,0,0,0.7);display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box';
        const box = document.createElement('div');
        box.style.cssText = 'background:#1a1a2e;border:2px solid ' + color + ';border-radius:10px;padding:16px 12px;font-family:Arial,sans-serif;color:#eee;font-size:12px;width:100%;max-width:520px;max-height:90vh;overflow-y:auto;box-shadow:0 4px 24px rgba(0,0,0,0.7)';
        box.innerHTML = '<div style="display:flex;align-items:center;margin-bottom:12px;position:relative"><b style="font-size:14px;color:' + color + ';width:100%;text-align:center">' + t('confirmMessagePreviewTitle') + '</b><span id="zoe-gb-preview-x" style="cursor:pointer;font-size:16px;color:#999;position:absolute;right:0;top:0">&times;</span></div>';
        const esc = String(text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
        // A imagem sai primeiro para um marcador: assim a URL do src não é
        // transformada em link (ficaria um <a> dentro do atributo).
        const imgs = [];
        let html = esc.replace(/\[img\]([\s\S]*?)\[\/img\]/gi, function(m, url) {
            imgs.push(url);
            return '\u0001IMG' + (imgs.length - 1) + '\u0001';
        });
        html = html.replace(/\[b\]/gi, '<b>').replace(/\[\/b\]/gi, '</b>')
                   .replace(/\[i\]/gi, '<i>').replace(/\[\/i\]/gi, '</i>')
                   .replace(/\[u\]/gi, '<u>').replace(/\[\/u\]/gi, '</u>');
        html = html.replace(/(https?:\/\/[^\s<>"]+)/g, '<a href="$1" target="_blank" rel="noopener" style="color:' + color + ';word-break:break-all">$1</a>');
        html = html.replace(/\u0001IMG(\d+)\u0001/g, function(m, i) {
            return '<img src="' + String(imgs[Number(i)] || '') + '" style="max-width:100%;height:auto;border:1px solid ' + color + ';border-radius:4px;margin:4px 0;display:block">';
        });
        const body = document.createElement('div');
        body.innerHTML = html.trim() ? html : '<i style="color:#888">(mensagem vazia)</i>';
        body.style.cssText = 'white-space:pre-wrap;word-break:break-word;padding:8px;background:#16213e;border:1px solid #555;border-radius:6px;color:#ddd;font-size:12px;line-height:1.5';
        box.appendChild(body);
        overlay.appendChild(box);
        document.body.appendChild(overlay);
        const close = () => {
            document.removeEventListener('keydown', onKey);
            overlay.remove();
        };
        const onKey = (e) => { if (e && e.key === 'Escape') close(); };
        box.querySelector('#zoe-gb-preview-x').onclick = close;
        overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(); });
        document.addEventListener('keydown', onKey);
    }

    // Confirmação da mensagem antes de publicar no painel (opção "Confirmar
    // Mensagem" da modal "Editar Publicação no Painel"). A caixa mostra o
    // TEMPLATE — com as variáveis (*round*, *image_stats*, *url*, ...) tal como
    // na modal de edição — e o botão "Pré-Vizualização" mostra o texto final que
    // vai ser publicado, já com a imagem e a URL resolvidas.
    // resolve({ send:true, text, makeDefault }) ao clicar em "Enviar"
    // (text = template editado) e resolve(null) ao cancelar (botão, Esc ou
    // clique fora).
    function showGuestbookConfirmDialog(template, accent, renderMessage) {
        return new Promise(resolve => {
            const color = accent || '#4caf50';
            const render = (tpl) => {
                if (!renderMessage) return String(tpl || '');
                try { return String(renderMessage(tpl) || ''); }
                catch (e) {
                    console.warn('ZOE Clash: erro na pré-visualização da mensagem:', e && e.message);
                    return String(tpl || '');
                }
            };
            const overlay = document.createElement('div');
            overlay.id = 'zoe-gb-confirm';
            overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;z-index:10000005;background:rgba(0,0,0,0.6);display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box';
            const box = document.createElement('div');
            box.style.cssText = 'background:#1a1a2e;border:2px solid ' + color + ';border-radius:10px;padding:16px 12px;font-family:Arial,sans-serif;color:#eee;font-size:13px;width:100%;max-width:520px;max-height:90vh;overflow-y:auto;box-shadow:0 4px 24px rgba(0,0,0,0.7)';
            box.innerHTML = '<div style="display:flex;align-items:center;margin-bottom:12px"><b style="font-size:14px;color:' + color + ';width:100%;text-align:center">' + t('confirmMessageTitle') + '</b></div>';
            box.innerHTML += '<textarea id="zoe-gb-confirm-text" style="width:100%;min-height:150px;padding:8px;border:1px solid #555;border-radius:6px;background:#16213e;color:#eee;font-size:12px;font-family:Arial,sans-serif;box-sizing:border-box;resize:vertical;line-height:1.5"></textarea>';
            box.innerHTML += '<div style="font-size:11px;color:#888;margin-top:4px;line-height:1.5">' + t('confirmMessageTemplateHint') + '</div>';
            box.innerHTML += '<label style="display:flex;align-items:center;gap:8px;margin-top:10px;color:#ccc;cursor:pointer;font-size:12px"><input type="checkbox" id="zoe-gb-confirm-default" style="cursor:pointer;width:16px;height:16px;flex-shrink:0"> ' + t('confirmMessageMakeDefault') + '</label>';
            box.innerHTML += '<div style="display:flex;justify-content:flex-end;align-items:center;gap:12px;margin-top:14px"><button id="zoe-gb-confirm-preview" style="background:#ff9800;color:#fff;border:none;padding:8px 16px;border-radius:4px;cursor:pointer;font-size:12px">' + t('confirmMessagePreview') + '</button><button id="zoe-gb-confirm-cancel" style="background:#555;color:#fff;border:none;padding:8px 18px;border-radius:4px;cursor:pointer;font-size:12px">' + t('templateModalCancel') + '</button><button id="zoe-gb-confirm-send" style="background:' + color + ';color:#fff;border:none;padding:8px 22px;border-radius:4px;cursor:pointer;font-size:12px;font-weight:bold">' + t('confirmMessageSend') + '</button></div>';
            overlay.appendChild(box);
            document.body.appendChild(overlay);
            const ta = box.querySelector('#zoe-gb-confirm-text');
            ta.value = String(template || '');
            const onKey = (e) => {
                if (!e || e.key !== 'Escape') return;
                // Com a pré-visualização aberta, o Esc fecha só a pré-visualização
                // (o handler dela corre depois deste); não cancela a publicação.
                if (document.querySelector('#zoe-gb-preview')) return;
                finish(null);
            };
            const finish = (value) => {
                document.removeEventListener('keydown', onKey);
                overlay.remove();
                resolve(value);
            };
            const previewBtn = box.querySelector('#zoe-gb-confirm-preview');
            if (previewBtn) previewBtn.onclick = () => {
                if (typeof showGuestbookMessagePreview === 'function') showGuestbookMessagePreview(render(ta.value), color);
            };
            box.querySelector('#zoe-gb-confirm-cancel').onclick = () => finish(null);
            box.querySelector('#zoe-gb-confirm-send').onclick = () => finish({
                send: true,
                text: ta.value,
                makeDefault: box.querySelector('#zoe-gb-confirm-default').checked
            });
            overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) finish(null); });
            document.addEventListener('keydown', onKey);
            try { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); } catch(e) {}
        });
    }

    // --- Tabela de confrontos StatsXente (*elo*) ---

    function parseClashMatchupTable(html) {
        const rows = [];
        if (!html) return rows;
        const tableRe = /<table\b[^>]*\bshow444\b[^>]*>([\s\S]*?)<\/table>/i;
        const tm = html.match(tableRe);
        const body = tm ? tm[1] : html;
        const trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
        let tr;
        while ((tr = trRe.exec(body)) !== null) {
            const rowHtml = tr[1];
            if (!/class\s*=\s*["']?(?:user_team|name_team)\b/i.test(rowHtml)) continue;
            const cells = [];
            const tdRe = /<td[^>]*>([\s\S]*?)<\/td>/gi;
            let td;
            while ((td = tdRe.exec(rowHtml)) !== null) cells.push(td[1]);
            if (cells.length < 10) continue;
            const clean = (s) => (s || '').replace(/<[^>]*>/g, '').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/\s+/g, ' ').trim();
            const cleanNum = (s) => clean(s).replace(/\./g, ' ');
            rows.push({
                user: clean(cells[0]),
                team: clean(cells[1]),
                rivalTeam: clean(cells[3]),
                rivalUser: clean(cells[4]),
                eloEquipa: cleanNum(cells[5]),
                eloAdversario: cleanNum(cells[6]),
                eloDiff: cleanNum(cells[7]),
                lmvEquipa: cleanNum(cells[8]),
                lmvAdversario: cleanNum(cells[9])
            });
        }
        return rows;
    }

    function parseLmvNum(s) {
        return parseInt(String(s || '').replace(/[^\d]/g, ''), 10) || 0;
    }

    function formatLmvDiff(n) {
        const neg = n < 0;
        const abs = String(Math.abs(n));
        let out = '';
        for (let i = 0; i < abs.length; i++) {
            if (i > 0 && (abs.length - i) % 3 === 0) out += ' ';
            out += abs[i];
        }
        return (n === 0 ? '' : (neg ? '-' : '+')) + out;
    }

    function formatEloDiff(s) {
        const str = String(s || '').trim();
        if (!str || str === '0' || str.charAt(0) === '-') return str;
        return '+' + str;
    }

    function buildEloBlock(html) {
        try {
            const rows = parseClashMatchupTable(html);
            if (!rows.length) return '';
            const lines = [];
            for (const r of rows) {
                const lmvDiff = formatLmvDiff(parseLmvNum(r.lmvEquipa) - parseLmvNum(r.lmvAdversario));
                lines.push(r.user + ' (' + r.team + ') - ELO (' + r.eloEquipa + ') - LMV (' + r.lmvEquipa + ')');
                lines.push(r.rivalUser + ' (' + r.rivalTeam + ') - ELO (' + r.eloAdversario + ') - LMV (' + r.lmvAdversario + ')');
                lines.push('Resumo: ELO (' + r.eloDiff + ') - LMV (' + lmvDiff + ')');
                lines.push('');
            }
            return lines.join('\n').trim();
        } catch(e) {
            console.warn('ZOE Clash: erro ao gerar bloco ELO:', e.message);
            return '';
        }
    }

    // códigos por confronto: *user*, *user_rival*, *team*, *team_rival*, *elo*, *elo_rival*, *LMV*, *LMV_rival*, *elo_dif*, *LMV_dif*
    function renderMatchupRow(template, r) {
        const lmvDiff = formatLmvDiff(parseLmvNum(r.lmvEquipa) - parseLmvNum(r.lmvAdversario));
        return template
            .replace(/\*user_rival\*/g, r.rivalUser)
            .replace(/\*user\*/g, r.user)
            .replace(/\*team_rival\*/g, r.rivalTeam)
            .replace(/\*team\*/g, r.team)
            .replace(/\*elo_rival\*/g, r.eloAdversario)
            .replace(/\*elo_dif\*/g, formatEloDiff(r.eloDiff))
            .replace(/\*elo\*/g, r.eloEquipa)
            .replace(/\*LMV_rival\*/g, r.lmvAdversario)
            .replace(/\*LMV_dif\*/g, lmvDiff)
            .replace(/\*LMV\*/g, r.lmvEquipa);
    }

    function renderMatchupCodes(template, rows) {
        if (!rows || !rows.length) return null;
        if (!/\*(user|user_rival|team|team_rival|elo|elo_rival|LMV|LMV_rival|elo_dif|LMV_dif)\*/.test(template)) return null;
        return rows.map(r => renderMatchupRow(template, r)).join('\n');
    }

    // O ManagerZone chama-lhe "Elite Division"; nas mensagens (código *division*)
    // passa a aparecer apenas "Elite".
    function divisionDisplayName(division) {
        const s = String(division || '').trim();
        if (!s) return '';
        if (/^elite(\s+division)?$/i.test(s)) return 'Elite';
        return s;
    }

    // O "⚙" fica vermelho quando o template do painel não tem nenhuma das
    // variáveis de imagem. Basta uma delas: *image* OU *image_stats*.
    // (indexOf em vez de regex: são literais e assim não há escapes trocados.)
    function templateHasImageVariable(template) {
        const tpl = String(template || '');
        return tpl.indexOf('*image*') >= 0 || tpl.indexOf('*image_stats*') >= 0;
    }

    // Tempo em falta no formato compacto dos avisos de AutoRun/Lembrete:
    // até 24h mantém-se "23:05h"; a partir de 1 dia passa a "2d 1h" (em vez
    // de "49:05h", que obriga a fazer a conta de cabeça).
    function formatHorasAte(ms) {
        let totalMin = Math.floor(Number(ms) / 60000);
        if (!isFinite(totalMin) || totalMin < 0) totalMin = 0;
        const days = Math.floor(totalMin / 1440);
        const hours = Math.floor((totalMin % 1440) / 60);
        const minutes = totalMin % 60;
        if (days > 0) return days + 'd ' + hours + 'h';
        return hours + ':' + String(minutes).padStart(2, '0') + 'h';
    }

        function buildGuestbookMessage(template, pageInfo, imageUrlPlain, eloBlock, eloRows, isPreview, imageUrlStats) {
        if (!template || !template.trim()) return '';
        if (!imageUrlStats) imageUrlStats = imageUrlPlain;
        let msg = template.replace(/\*round\*/g, pageInfo.round || '?')
                          .replace(/\*season\*/g, pageInfo.season || '?')
                          .replace(/\*division\*/g, divisionDisplayName(pageInfo.division) || '?')
                          .replace(/\*rival\*/g, pageInfo.rival || '');
        const perMatchup = renderMatchupCodes(msg, eloRows);
        if (perMatchup !== null) {
            msg = perMatchup;
        } else {
            msg = msg.replace(/\*elo\*/g, eloBlock || '');
        }
        if (imageUrlPlain) {
            msg = msg.replace(/\*image\*/g, '[img]' + imageUrlPlain + '[/img]');
        } else {
            msg = msg.replace(/\*image\*/g, '');
        }
        if (imageUrlStats) {
            msg = msg.replace(/\*image_stats\*/g, '[img]' + imageUrlStats + '[/img]');
        } else {
            msg = msg.replace(/\*image_stats\*/g, '');
        }
        const urlForLink = imageUrlStats || imageUrlPlain || '';
        if (urlForLink) {
            if (isPreview) {
                msg = msg.replace(/\*url\*/g, '*url*');
            } else {
                msg = msg.replace(/\*url\*/g, urlForLink);
            }
        } else {
            msg = msg.replace(/\*url\*/g, '');
        }
        return msg;
    }

    // mensagem PM do chat: renderizada para UM confronto (o do manager destinatário)
    function buildChatMessage(template, pageInfo, row, managerName, managerNames) {
        if (!template || !template.trim()) return '';
        let msg = template.replace(/\*round\*/g, pageInfo.round || '?')
                          .replace(/\*season\*/g, pageInfo.season || '?')
                          .replace(/\*division\*/g, divisionDisplayName(pageInfo.division) || '?')
                          .replace(/\*rival\*/g, pageInfo.rival || '');
        if (row) {
            msg = renderMatchupRow(msg, row);
        } else {
            msg = msg.replace(/\*(?:user|user_rival|team|team_rival|elo|elo_rival|LMV|LMV_rival|elo_dif|LMV_dif)\*/g, '');
        }
        msg = msg.replace(/\*managers\*/g, managerNames || '')
                 .replace(/\*name\*/g, managerName || '');
        return msg;
    }

    async function postToGuestbook(message, sport, boardType, ourId, failureCtx) {
        const statusEl = document.getElementById('zoe-status');
        const bbcode = message;
        const failure = failureCtx || null;
        const fail = (stage, reason) => {
            if (failure) {
                failure.stage = stage;
                failure.reason = String(reason || 'Falha desconhecida');
            }
            return false;
        };

        if (boardType === 'none' || !boardType) {
            if (statusEl) statusEl.textContent = t('postingToGuestbook');
            console.log('ZOE Guestbook: a postar no guestbook próprio');
            const pageResp = await new Promise((resolve, reject) => {
                GM_xmlhttpRequest({
                    method: 'GET',
                    url: 'https://www.managerzone.com/?p=guestbook&changesport=' + sport,
                    onload: (r) => { console.log('ZOE Guestbook: página carregada, length =', r.responseText.length); resolve(r.responseText); },
                    onerror: () => reject(new Error('Falha ao carregar guestbook'))
                });
            });
            const actionMatch = pageResp.match(/action="\/ajax\.php\?p=messageBoard[^"]*ident_id=(\d+)/);
            const identId = actionMatch ? actionMatch[1] : null;
            console.log('ZOE Guestbook: identId =', identId);
            if (!identId) {
                if (statusEl) statusEl.innerHTML = '<span style="color:#f44336">Erro: ident_id não encontrado no guestbook.</span>';
                console.error('ZOE Guestbook: ident_id não encontrado no HTML');
                return fail('guestbook-ident', 'ident_id não encontrado no guestbook');
            }
            const postData = 'msg=' + encodeURIComponent(bbcode) + '&sport=' + sport;
            console.log('ZOE Guestbook: POST para ident_id=' + identId);
            let postResp = null;
            let retries = 0;
            const maxRetries = 3;
            while (retries <= maxRetries) {
                postResp = await new Promise((resolve, reject) => {
                    GM_xmlhttpRequest({
                        method: 'POST',
                        url: 'https://www.managerzone.com/ajax.php?p=messageBoard&sub=write&template=1&ident_id=' + identId + '&sport=' + sport,
                        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                        data: postData,
                        onload: (r) => { console.log('ZOE Guestbook: resposta =', r.status, r.responseText.substring(0, 300)); resolve(r); },
                        onerror: (e) => reject(new Error('Falha ao postar no guestbook'))
                    });
                });
                const body = (postResp.responseText || '').trim();
                if (postResp.status === 200 && body !== '["false"]' && body !== '' && body !== 'false') break;
                retries++;
                if (retries > maxRetries) break;
                console.warn('ZOE Guestbook: post rejeitado (' + body.substring(0, 60) + '), tentativa ' + retries + '/' + maxRetries + ' em 15s...');
                await new Promise(r => setTimeout(r, 15000));
            }
            const body = (postResp.responseText || '').trim();
            if (postResp.status === 200 && body !== '["false"]' && body !== '' && body !== 'false') {
                if (statusEl) statusEl.innerHTML = '<span style="color:#ffffff">' + t('imagePostedGuestbook') + '</span>';
                return true;
            } else {
                console.error('ZOE Guestbook: falha ao postar, resposta =', postResp.status, body.substring(0, 200));
                if (statusEl) statusEl.innerHTML = '<span style="color:#f44336">Erro ao postar no guestbook (resposta rejeitada).</span>';
                return fail('guestbook-post', 'Guestbook rejeitou o post (HTTP ' + postResp.status + '): ' + body.substring(0, 200));
            }
        } else {
            const boardTypeMap = { open: 1, federation: 2, team: 3 };
            const bt = boardTypeMap[boardType];
            const boardLabel = { open: t('boardOpen'), federation: t('boardFederation'), team: t('boardTeam') }[boardType];
            if (statusEl) statusEl.textContent = t('postingToBoard') + ' "' + boardLabel + '"...';
            console.log('ZOE Board: a postar no painel federation — boardType =', bt, '(' + boardLabel + ')');

            try {
                const boardUrl = 'https://www.managerzone.com/ajax.php?p=messageBoard&template=6&sub=board_template&ident_id=' + ourId + '&board_type=' + bt + '&sport=' + sport;
                console.log('ZOE Board: a buscar template do painel —', boardUrl);
                const boardPageHtml = await new Promise((resolve, reject) => {
                    GM_xmlhttpRequest({
                        method: 'GET',
                        url: boardUrl,
                        headers: {
                            'Referer': 'https://www.managerzone.com/?p=federations&sub=clash&changesport=' + sport
                        },
                        onload: (r) => {
                            const txt = r.responseText || '';
                            console.log('ZOE Board: template length =', txt.length);
                            resolve(txt);
                        },
                        onerror: () => reject(new Error('Falha ao carregar painel')),
                        ontimeout: () => reject(new Error('Timeout ao carregar painel'))
                    });
                });
                if (!boardPageHtml || boardPageHtml.length < 100) {
                    console.warn('ZOE Board: template do painel "' + boardLabel + '" vazio (' + (boardPageHtml ? boardPageHtml.length : 0) + ' bytes), a tentar postar mesmo assim...');
                }
                const selectedMatch = boardPageHtml.match(/board_type[=:]\s*['"]?(\d)['"]?/);
                console.log('ZOE Board: board type no template =', selectedMatch ? selectedMatch[1] : 'não encontrado');

                const postData = 'msg=' + encodeURIComponent(bbcode) + '&board_type=' + bt;
                const postUrl = 'https://www.managerzone.com/ajax.php?p=messageBoard&sub=write&template=6&ident_id=' + ourId + '&board_type=' + bt + '&sport=' + sport;
                console.log('ZOE Board: POST para', postUrl);
                const postResp = await new Promise((resolve, reject) => {
                    GM_xmlhttpRequest({
                        method: 'POST',
                        url: postUrl,
                        headers: {
                            'Content-Type': 'application/x-www-form-urlencoded',
                            'Referer': 'https://www.managerzone.com/?p=federations&sub=clash&changesport=' + sport
                        },
                        data: postData,
                        onload: (r) => {
                            const txt = r.responseText || '';
                            console.log('ZOE Board: resposta =', r.status, txt.substring(0, 300));
                            resolve(r);
                        },
                        onerror: () => reject(new Error('Falha ao postar no painel')),
                        ontimeout: () => reject(new Error('Timeout ao postar no painel'))
                    });
                });
                if (postResp.status !== 200) {
                    if (statusEl) statusEl.innerHTML = '<span style="color:#f44336">Erro no post: HTTP ' + postResp.status + '</span>';
                    return fail('board-http', 'Painel recusou o post: HTTP ' + postResp.status);
                } else {
                    const respBody = (postResp.responseText || '').trim();
                    console.log('ZOE Board: resposta body =', respBody.substring(0, 300));
                    if (respBody === '["false"]' || respBody === '' || respBody === 'false') {
                        const errMsg = 'Erro ao postar em "' + boardLabel + '".<br>Verifica se tens permissão para escrever neste painel.';
                        console.error('ZOE Board:', errMsg);
                        if (statusEl) statusEl.innerHTML = '<span style="color:#f44336;font-weight:bold">' + errMsg + '</span>';
                        return fail('board-post', 'Painel recusou o post em "' + boardLabel + '"; verifica permissões de escrita');
                    } else {
                        if (statusEl) statusEl.innerHTML = '<span style="color:#ffffff">' + t('imagePostedBoard') + ' "' + boardLabel + '"!</span>';
                        return true;
                    }
                }
            } catch(e) {
                console.error('ZOE Board: erro —', e.message);
                if (statusEl) statusEl.innerHTML = '<span style="color:#f44336">Erro ao postar no painel "' + boardLabel + '": ' + e.message + '</span>';
                return fail('board-error', 'Erro ao postar no painel "' + boardLabel + '": ' + e.message);
            }
        }
    }

    // --- Existing Post Check ---

    // Resultado da verificação:
    //   'found'   -> já existe imagem para esta jornada (bloquear)
    //   'clear'   -> painéis lidos e nenhuma imagem encontrada (pode publicar)
    //   'unknown' -> não foi possível confirmar (bloquear por segurança)
    // A distinção entre 'clear' e 'unknown' é essencial: antes, uma falha de
    // rede era tratada como "não há post" e o script publicava às cegas.
    const EXISTING_POST_BOARDS = {
        1: 'aberto (board_type=1)',
        2: 'federacao (board_type=2)',
        3: 'equipa (board_type=3)'
    };

    // Interruptor de TESTE. Com true, a verificação de posts existentes não lê
    // os painéis e a marca de jornada publicada é ignorada/não é escrita: o
    // script publica mesmo que a jornada já tenha imagem. Serve para testar o
    // fluxo antes de partilhar o script — deixar SEMPRE a false na versão
    // partilhada. A trava entre abas mantém-se ativa mesmo em teste.
    const TEMP_DISABLE_EXISTING_POST_CHECK = false;	//Default: false

    // Traduz a configuração do painel de destino para o nome usado na verificação.
    function boardNameForSetting(boardType) {
        if (boardType === 'open') return EXISTING_POST_BOARDS[1];
        if (boardType === 'team') return EXISTING_POST_BOARDS[3];
        if (boardType === 'none') return 'guestbook';
        return EXISTING_POST_BOARDS[2];
    }

    async function checkExistingClashPost(sport, ourId, nextRound, opts) {
        // Interruptor de teste (ver TEMP_DISABLE_EXISTING_POST_CHECK). Não
        // devolve 'clear' para o log deixar claro que não houve verificação.
        if (TEMP_DISABLE_EXISTING_POST_CHECK) {
            console.log('ZOE Clash: [TESTE] verificação de posts existentes desativada (TEMP_DISABLE_EXISTING_POST_CHECK = true) — a trava entre abas continua ativa');
            return { status: 'disabled', round: (nextRound && nextRound.round) || null };
        }
        const options = opts || {};
        // Painel onde o script vai publicar. Se este não puder ser lido, não há
        // como garantir que a jornada já não foi publicada -> 'unknown'.
        const requiredBoard = options.requiredBoard
            || boardNameForSetting(options.boardType);
        // Verificação final (imediatamente antes de publicar): só interessa o
        // painel de destino. Ler os outros 3 acrescentava ~10s sem utilidade.
        const onlyDestination = options.onlyDestination === true;
        const destBoardType = (function() {
            const bt = options.boardType;
            if (bt === 'open') return 1;
            if (bt === 'team') return 3;
            if (bt === 'none') return null;
            if (bt === undefined || bt === null) return 2;
            return 2;
        })();
        const needGuestbook = !onlyDestination || destBoardType === null;
        try {
            if (!nextRound) nextRound = await fetchNextRoundData(sport);
            if (!nextRound || !nextRound.ts) {
                console.log('ZOE Clash: sem calendário válido — verificação de posts existentes impossível');
                return { status: 'unknown', round: null, error: 'sem calendario' };
            }
            const fmt = (d) => String(d.getDate()).padStart(2,'0') + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + d.getFullYear();
            const targetDate = new Date(nextRound.ts);
            const dayBefore = new Date(targetDate);
            dayBefore.setDate(dayBefore.getDate() - 1);
            const targetDates = [fmt(targetDate), fmt(dayBefore)];
            console.log('ZOE Clash: a verificar mensagens existentes para jornada #' + nextRound.round + ' nas datas ' + targetDates.join(', '));

            const readBoard = (board) => new Promise(resolve => {
                let done = false;
                const finish = (html) => { if (!done) { done = true; resolve({ board: board, html: html || '' }); } };
                try {
                    GM_xmlhttpRequest({
                        method: 'GET', url: board.url,
                        timeout: 10000,
                        onload: (r) => {
                            try {
                                const txt = (r.responseText || '').trim();
                                const arr = JSON.parse(txt);
                                finish(Array.isArray(arr) && typeof arr[0] === 'string' ? arr[0] : '');
                            } catch(e) { finish(''); }
                        },
                        onerror: () => finish(''), ontimeout: () => finish('')
                    });
                } catch(e) { finish(''); }
            });

            // Todos os painéis em paralelo. Antes eram lidos um a um, com 15s de
            // timeout cada: 13-20s por execução só nesta verificação (log1/log2).
            const boardTypes = onlyDestination
                ? (destBoardType === null ? [] : [destBoardType])
                : [1, 2, 3];
            const boardPromises = boardTypes.map(bt => readBoard({
                name: EXISTING_POST_BOARDS[bt],
                url: 'https://www.managerzone.com/ajax.php?p=messageBoard&sub=read&template=6&ident_id=' + ourId + '&board_type=' + bt + '&offset=0&sport=' + sport
            }));

            const gbPagePromise = needGuestbook ? new Promise(resolve => {
                try {
                    GM_xmlhttpRequest({
                        method: 'GET', url: 'https://www.managerzone.com/?p=guestbook&changesport=' + sport + '&_nocache=' + Date.now(),
                        timeout: 10000,
                        onload: (r) => {
                            const txt = r.responseText || '';
                            resolve({ html: txt, ok: r.status === 200 && txt.length > 0 });
                        },
                        onerror: () => resolve({ html: '', ok: false }), ontimeout: () => resolve({ html: '', ok: false })
                    });
                } catch(e) { resolve({ html: '', ok: false }); }
            }) : Promise.resolve({ html: '', ok: false });

            const gbPage = await gbPagePromise;
            const gbMatch = gbPage.html.match(/action="\/ajax\.php\?p=messageBoard[^"]*ident_id=(\d+)/);
            const gbUid = gbMatch ? gbMatch[1] : null;
            const gbBoardPromise = (needGuestbook && gbUid)
                ? readBoard({ name: 'guestbook', url: 'https://www.managerzone.com/ajax.php?p=messageBoard&sub=read&template=1&ident_id=' + gbUid + '&offset=0&sport=' + sport })
                : Promise.resolve(null);

            const results = await Promise.all(boardPromises.concat([gbBoardPromise]));

            const readOk = { 'guestbook': !!gbUid && gbPage.ok };
            for (const result of results) {
                if (!result) continue;
                const board = result.board;
                const html = result.html;
                if (!html || html.length < 100) {
                    console.log('ZOE Clash: ' + board.name + ' — sem dados');
                    readOk[board.name] = false;
                    continue;
                }
                readOk[board.name] = true;
                const msgRegex = /<div[^>]*id="board_message_container_(\d+)"[^>]*>[\s\S]*?<span class="date">([^<]*)<\/span>[\s\S]*?<div class="board_message">([\s\S]*?)<\/div>\s*<\/div>\s*<\/div>/gi;
                let m;
                while ((m = msgRegex.exec(html)) !== null) {
                    const datePart = (m[2] || '').trim().split(' ')[0];
                    if (!datePart) continue;
                    const content = m[3] || '';
                    // Qualquer serviço de upload serve (imgbb, catbox, pomf).
                    // Antes só reconhecia ibb.co e, após a troca de serviço, voltava
                    // a publicar a mesma jornada em cada navegação.
                    const hasImage = contentHasImageUrl(content);
                    if (targetDates.includes(datePart) && hasImage) {
                        console.log('ZOE Clash: mensagem com imagem encontrada em ' + board.name + ', data=' + datePart + ' — a saltar publicacao');
                        return { status: 'found', round: nextRound.round, board: board.name };
                    }
                }
            }

            // Se o painel de destino não foi lido, não podemos afirmar que está limpo.
            if (!readOk[requiredBoard]) {
                console.log('ZOE Clash: painel obrigatório não lido (' + requiredBoard + ') — a bloquear por segurança');
                return { status: 'unknown', round: nextRound.round, error: 'painel inacessivel: ' + requiredBoard };
            }
            return { status: 'clear', round: nextRound.round };
        } catch(e) {
            console.warn('ZOE Clash: erro ao verificar mensagens existentes:', e.message);
            return { status: 'unknown', round: (nextRound && nextRound.round) || null, error: e.message };
        }
    }

    // --- Trava de publicação entre abas ---
    // Duas abas chegam a verificar o painel ao mesmo tempo, não encontram nada e
    // publicam as duas. A trava em GM storage (partilhada por todas as abas do
    // mesmo navegador) fecha essa janela: cada aba escreve o seu token, espera e
    // volta a ler; só a que continuar a ser dona avança.
    const CLASH_POST_LOCK_PREFIX = 'zoe_clash_post_lock_';
    const CLASH_POST_MARK_PREFIX = 'zoe_clash_posted_';
    const CLASH_POST_LOCK_TTL_MS = 5 * 60 * 1000;
    // A marca só precisa de cobrir abas/execuções próximas. Ficar 30 min evita
    // que uma imagem apagada do painel fique bloqueada para sempre; a leitura
    // do painel continua a ser a autoridade para o resto.
    const CLASH_POST_MARK_TTL_MS = 30 * 60 * 1000;

    function readClashPostLock(sport) {
        try {
            const rec = JSON.parse(GM_getValue(CLASH_POST_LOCK_PREFIX + sport, 'null'));
            if (!rec || !rec.token) return null;
            if (rec.expires && rec.expires < Date.now()) return null;
            return rec;
        } catch(e) { return null; }
    }

    async function acquireClashPostLock(sport, round) {
        const key = CLASH_POST_LOCK_PREFIX + sport;
        const now = Date.now();
        const token = now.toString(36) + '-' + Math.random().toString(36).slice(2) + '-' + Math.floor(Math.random() * 1e9).toString(36);
        // Se outra aba está a publicar, não roubar a trava. Só se assume uma
        // trava expirada (aba fechada/crash); uma trava ativa bloqueia sempre,
        // porque duplicar é pior do que esperar.
        const current = readClashPostLock(sport);
        if (current && current.token !== token && (now - (current.ts || 0)) < CLASH_POST_LOCK_TTL_MS) {
            console.log('ZOE Clash: outra aba está a publicar (trava com ' + Math.round((now - current.ts) / 1000) + 's) — a abortar');
            return null;
        }
        GM_setValue(key, JSON.stringify({ round: Number(round) || null, token: token, ts: now, expires: now + CLASH_POST_LOCK_TTL_MS }));
        // Pequena espera para deixar a escrita de outra aba chegar (last write wins).
        await new Promise(r => setTimeout(r, 1200));
        const winner = readClashPostLock(sport);
        if (!winner || winner.token !== token) {
            console.log('ZOE Clash: outra aba ganhou a trava de publicação — a abortar');
            return null;
        }
        return { key: key, token: token };
    }

    function releaseClashPostLock(sport, lock) {
        if (!lock) return;
        const current = readClashPostLock(sport);
        if (current && current.token === lock.token) GM_setValue(lock.key, 'null');
    }

    // Marca persistente (por desporto) da última jornada publicada. Serve de
    // atalho entre abas e entre execuções, mesmo antes de o painel refletir o post.
    function getClashPostedMark(sport) {
        try {
            const rec = JSON.parse(GM_getValue(CLASH_POST_MARK_PREFIX + sport, 'null'));
            if (!rec || !rec.round) return null;
            return rec;
        } catch(e) { return null; }
    }

    function setClashPostedMark(sport, round) {
        GM_setValue(CLASH_POST_MARK_PREFIX + sport, JSON.stringify({ round: Number(round) || null, ts: Date.now() }));
    }

    function clearClashPostedMark(sport) {
        try { GM_setValue(CLASH_POST_MARK_PREFIX + sport, 'null'); } catch(e) {}
    }

    // URL de imagem em texto ou BBCode (imgbb, catbox, pomf, ...). Qualquer
    // serviço serve: basta a extensão do ficheiro ou um <img src> http(s).
    function contentHasImageUrl(content) {
        const text = String(content || '');
        return /https?:\/\/[^\s"'<>]+\.(?:png|jpe?g|gif|webp|bmp)(?:[?#][^\s"'<>]*)?/i.test(text) ||
               /<img[^>]+src\s*=\s*["']?https?:\/\//i.test(text);
    }

    // --- Status bar auto-hide ---
    // A barra #zoe-status é partilhada por todo o fluxo do Clash. O timer só é
    // agendado no fim do fluxo, por isso as mensagens de progresso não desaparecem
    // a meio. Qualquer novo fluxo cancela um timer pendente e reativa a barra.
    function cancelStatusAutoHide() {
        if (window._zoeStatusHideTimer) { clearTimeout(window._zoeStatusHideTimer); window._zoeStatusHideTimer = null; }
        if (window._zoeStatusFadeTimer) { clearTimeout(window._zoeStatusFadeTimer); window._zoeStatusFadeTimer = null; }
        if (window._zoeStatusCountdownTimer) { clearInterval(window._zoeStatusCountdownTimer); window._zoeStatusCountdownTimer = null; }
        const countdown = document.getElementById('zoe-status-countdown');
        if (countdown && countdown.parentNode) countdown.parentNode.removeChild(countdown);
    }

    function scheduleStatusAutoHide(delayMs) {
        cancelStatusAutoHide();
        const el = document.getElementById('zoe-status');
        if (!el) return;
        const total = typeof delayMs === 'number' ? delayMs : 5000;
        const endAt = Date.now() + total;
        el.style.display = '';
        el.style.transition = '';
        el.style.opacity = '1';

        // Contador pequeno por baixo da mensagem final.
        const countdown = document.createElement('div');
        countdown.id = 'zoe-status-countdown';
        countdown.style.cssText = 'margin-top:6px;font-size:11px;font-weight:normal;color:#aaa;line-height:1.2';
        el.appendChild(countdown);
        const updateCountdown = () => {
            const remaining = Math.max(1, Math.ceil((endAt - Date.now()) / 1000));
            countdown.textContent = t('statusAutoHideIn') + ' ' + remaining + 's...';
        };
        updateCountdown();
        window._zoeStatusCountdownTimer = setInterval(updateCountdown, 250);

        window._zoeStatusHideTimer = setTimeout(() => {
            window._zoeStatusHideTimer = null;
            cancelStatusAutoHide();
            el.style.transition = 'opacity 0.35s ease';
            el.style.opacity = '0';
            window._zoeStatusFadeTimer = setTimeout(() => {
                window._zoeStatusFadeTimer = null;
                if (el.parentNode) el.style.display = 'none';
            }, 380);
        }, total);
    }

    // --- Statsxente (timeout curto + uma nova tentativa) ---
    // O statsxente às vezes fica ~60 s pendurado e só no fim devolve a tabela vazia (servidor
    // sem o par em cache). Com 60 s de timeout e uma repetição, damos tempo ao servidor para
    // responder mesmo quando está lento ou sem o par em cache.
    const STATSXENTE_TIMEOUT_MS = 60000;
    const STATSXENTE_MAX_ATTEMPTS = 2;

    // Critérios de tabela válida — os mesmos usados a jusante no fluxo.
    function statsxenteTableHasGames(html) {
        const text = html || '';
        return text.trim().length >= 500 && /<tr[\s>]/i.test(text) && (text.match(/<tr[\s>]/gi) || []).length >= 3;
    }

    // Devolve sempre { html, timedOut, error } — nunca lança, para o fluxo decidir o fallback.
    async function fetchStatsxenteTable(url, label) {
        let html = '';
        let timedOut = false;
        let lastError = null;
        for (let attempt = 1; attempt <= STATSXENTE_MAX_ATTEMPTS; attempt++) {
            try {
                html = await new Promise((resolve, reject) => {
                    GM_xmlhttpRequest({
                        method: 'GET',
                        url: url,
                        timeout: STATSXENTE_TIMEOUT_MS,
                        onload: (r) => resolve(r.responseText || ''),
                        onerror: () => reject(new Error('Erro na API statsxente')),
                        ontimeout: () => reject(new Error('Timeout na API statsxente'))
                    });
                });
                timedOut = false;
                lastError = null;
                console.log('ZOE Clash: ' + label + ' response length =', html.length + (attempt > 1 ? ' (tentativa ' + attempt + ')' : ''));
            } catch (e) {
                html = '';
                timedOut = /timeout/i.test(e.message);
                lastError = e;
                console.error('ZOE Clash: ' + label + ' — tentativa ' + attempt + '/' + STATSXENTE_MAX_ATTEMPTS + ' falhou: ' + e.message);
            }
            if (statsxenteTableHasGames(html)) {
                return { html: html, timedOut: false, error: null };
            }
            if (attempt < STATSXENTE_MAX_ATTEMPTS) {
                console.log('ZOE Clash: ' + label + ' sem dados válidos (length = ' + (html || '').trim().length + ') — a repetir (tentativa ' + (attempt + 1) + '/' + STATSXENTE_MAX_ATTEMPTS + ')');
            }
        }
        return { html: html, timedOut: timedOut, error: lastError };
    }

    // --- Main Clash Flow ---

    async function startClashScreenshotFlow(autoRun) {
        const now = Date.now();
        if (startClashScreenshotFlow._running || now < (startClashScreenshotFlow._cooldownUntil || 0)) {
            console.log('ZOE Clash: fluxo já em curso ou em cooldown — a ignorar clique repetido (debounce)');
            return;
        }
        startClashScreenshotFlow._running = true;
                if (autoRun) {
            console.log('ZOE AutoRun: a verificar condições para execução...');
 const lockAcquired = await acquireRunLock();
            console.log('ZOE AutoRun: lock adquirido =', lockAcquired);
            if (!lockAcquired) {
                console.log('ZOE AutoRun: outro separador está a executar o fluxo, a saltar');
                // Libertar o flag, senão este separador fica permanentemente
                // marcado como "fluxo em curso" e nunca mais agenda nada.
                startClashScreenshotFlow._running = false;
                startClashScreenshotFlow._cooldownUntil = Date.now() + 3000;
                return;
            }
            startRunLockHeartbeat();
        }
        let flowImageGenerated = false;
        const flowImageUrls = {};
        let flowGuestbookPosted = null;
        let flowGuestbookTemplate = '';
        let flowGuestbookMessage = '';
        let flowChatResult = { status: 'not-attempted' };
        let flowLogContext = null;
        let flowError = null;
        let flowOutcome = 'started';
        const flowFailures = [];
        const addFlowFailure = (stage, reason, target) => {
            const msg = String(reason || 'Falha desconhecida');
            const item = { stage: stage || 'flow', reason: msg };
            if (target) item.target = target;
            flowFailures.push(item);
            if (!flowError) flowError = msg;
            return item;
        };
        const flowTimings = {};
        const flowLogStartSeq = zoeLogSeq;
        const flowStartedAt = Date.now();
        // Espera na modal de MP (PP+MP). É descontada à duração total:
        // o tempo conta desde o início até o script pedir a confirmação e
        // recomeça quando o utilizador clica em "Enviar". O pedido conta a
        // partir do momento em que o script fica à espera do utilizador, mesmo
        // que a aba esteja escondida e a modal só apareça quando ele volte.
        let flowModalWaitMs = 0;
        setPageLock(true);
        try {
        const t0 = performance.now();
        const logTiming = (label) => {
            const ms = Math.round(performance.now() - t0);
            flowTimings[label] = ms;
            console.log('ZOE TIMING: ' + label + ' — ' + ms + 'ms');
        };
        let statusEl = document.getElementById('zoe-status');
        if (!statusEl) {
            statusEl = document.createElement('div');
            statusEl.id = 'zoe-status';
            const statusColors = getSportStatusColors(detectCurrentSport());
            statusEl.style.cssText = 'position:fixed;top:10px;left:50%;transform:translateX(-50%);z-index:9999999;padding:10px 20px;background:' + statusColors.bg + ';color:' + statusColors.text + ';border:2px solid ' + statusColors.border + ';border-radius:8px;font-family:Arial,sans-serif;font-size:13px;box-shadow:0 4px 12px rgba(0,0,0,0.5);min-width:650px;text-align:center';
            document.body.appendChild(statusEl);
        }
        // Reativa a barra caso um fluxo anterior a tenha deixado escondida.
        cancelStatusAutoHide();
        if (statusEl) {
            statusEl.style.display = '';
            statusEl.style.transition = '';
            statusEl.style.opacity = '1';
            // Cada execução volta a pintar a barra com o tema do desporto: uma
            // mensagem de erro anterior pode tê-la deixado a vermelho.
            const barColors = getSportStatusColors(detectCurrentSport());
            statusEl.style.background = barColors.bg;
            statusEl.style.borderColor = barColors.border;
            statusEl.style.color = barColors.text;
            if (autoRun) statusEl.innerHTML = '<span style="color:#4caf50">[AUTO]</span> ' + t('detectingFederations');
            else statusEl.textContent = t('detectingFederations');
        }
        console.log('ZOE Clash: iniciar fluxo' + (autoRun ? ' (AUTO)' : ''));
        console.log('ZOE DEBUG startFlow: URL =', window.location.href);
        console.log('ZOE DEBUG startFlow: stored IDs =', JSON.stringify(getFedIdStorage()));
        const sport = detectCurrentSport();
        // Reagendamento para os abortos de segurança. Sem isto, um bloqueio
        // deixava o AutoRun parado até recarregar a página.
        const retryAutoRunLater = (delayMs, why) => {
            if (!autoRun) return;
            console.log('ZOE AutoRun: ' + why + ' — nova tentativa em ' + Math.round(delayMs / 60000) + ' min');
            if (window._zoeAutoRunTimer) clearTimeout(window._zoeAutoRunTimer);
            window._zoeAutoRunTimer = setTimeout(() => { scheduleAutoRun(sport).catch(function(e) { console.log('ZOE AutoRun: erro ao reagendar:', e && e.message); }); }, delayMs);
        };
        flowLogContext = { sport: sport, ourId: null, rivalId: null, autoRun: !!autoRun, pageInfo: null, trigger: autoRun ? 'auto' : 'manual' };
        const clashCfg = getClashSettings(sport);
        if (!autoRun) {
            if (!clashCfg.guestbookTemplate || !clashCfg.guestbookTemplate.trim()) {
                const confirmed = await showConfirmDialog('Atenção: Campo de "Mensagem" vazio. Nenhuma mensagem será publicada no painel de mensagens.<br><br>Deseja continuar mesmo assim?');
                if (!confirmed) { flowOutcome = 'cancelled-empty-guestbook'; return; }
            } else if (!/\*image\*/.test(clashCfg.guestbookTemplate) && !/\*image_stats\*/.test(clashCfg.guestbookTemplate)) {
                const confirmed = await showConfirmDialog('Atenção: Campo de "Mensagem" sem o código <b>*image*</b> ou <b>*image_stats*</b>. Nenhuma imagem será enviada para o painel de mensagens.<br><br>Deseja continuar mesmo assim?');
                if (!confirmed) { flowOutcome = 'cancelled-no-image-placeholder'; return; }
            }
        }
        const webAppUrl = getGoogleAppsScriptUrl();

        let ourId = await fetchOurFedId();
        logTiming('fetchOurFedId');
        console.log('ZOE Clash: ourId =', ourId);
        if (flowLogContext) flowLogContext.ourId = ourId || null;
        if (!ourId) {
            flowOutcome = 'error-no-federation';
            addFlowFailure('federation', 'Nenhuma federação encontrada');
            const storedIds = getFedIdStorage();
            const info = '<br><br><span style="font-size:11px;color:#aaa">IDs guardados — Futebol: <b style="color:#e94560">' + (storedIds.soccer || 'nenhum') + '</b> | Hoquei: <b style="color:#e94560">' + (storedIds.hockey || 'nenhum') + '</b></span>';
            if (statusEl) statusEl.innerHTML = '<span style="color:#f44336;font-weight:bold">Erro: Nenhuma federação encontrada. Contactar o user @ruisimoes</span>' + info;
            return;
        }
        // AJAX schedule data (rivalId, cid, pageInfo, rivalName)
        let scheduleData = null;
        try {
            scheduleData = await fetchNextRoundData(sport);
            logTiming('fetchNextRoundData');
            console.log('ZOE Clash: scheduleData =', JSON.stringify(scheduleData));
        } catch(e) {
            console.log('ZOE Clash: erro schedule AJAX:', e.message);
        }

        // Uma resposta transitória (ex.: página de logout devolvida por uma
        // sessão em paralelo) deixava scheduleData = null e o fluxo seguia até
        // ao fim com "Jornada ?". Repetir a leitura resolve o caso do log1.
        for (let attempt = 1; (!scheduleData || !scheduleData.round) && attempt <= 3; attempt++) {
            const waitMs = attempt * 2000;
            console.log('ZOE Clash: calendário indisponível — nova tentativa ' + attempt + '/3 em ' + (waitMs / 1000) + 's');
            await new Promise(r => setTimeout(r, waitMs));
            try {
                scheduleData = await fetchNextRoundData(sport);
                if (scheduleData) console.log('ZOE Clash: calendário recuperado na tentativa ' + attempt + ' — round=' + scheduleData.round);
            } catch(e) {
                console.log('ZOE Clash: tentativa ' + attempt + ' falhou:', e.message);
            }
        }
        // Sem calendário não há jornada: publicar seria publicar "Jornada ?".
        // Aborta antes de gerar imagem ou tocar no painel.
        if (!scheduleData || !scheduleData.round) {
            flowOutcome = 'error-no-schedule';
            addFlowFailure('schedule', 'Calendário indisponível — nada foi publicado');
            if (statusEl) statusEl.innerHTML = '<span style="color:#f44336;font-weight:bold">Erro: não foi possível ler o calendário.</span><br><span style="font-size:11px;color:#aaa">Nada foi publicado, para não enviar "Jornada ?" ao painel.</span>';
            console.log('ZOE Clash: ABORTADO — sem calendário; nada publicado');
            retryAutoRunLater(5 * 60 * 1000, 'sem calendário');
            return;
        }
        // Guardar já a jornada/época para que qualquer erro posterior
        // (antes de a imagem/template serem processados) leve a época ao log.
        if (flowLogContext) {
            flowLogContext.pageInfo = {
                round: String(scheduleData.round),
                season: scheduleData.season || '',
                division: scheduleData.division || '',
                rival: scheduleData.rivalName || ''
            };
        }

        logTiming('checkBoards');
        // Instante da última leitura do painel que devolveu "sem imagem". Só
        // uma marca local escrita depois disto pode cancelar a publicação.
        let clashPanelClearAt = 0;
        {
            const localMark = TEMP_DISABLE_EXISTING_POST_CHECK ? null : getClashPostedMark(sport);
            let existingRound = null;
            if (localMark && Number(localMark.round) === Number(scheduleData.round)
                && (Date.now() - (localMark.ts || 0)) < CLASH_POST_MARK_TTL_MS) {
                // Indício, não prova. A marca já mentiu (post dado como enviado
                // mas sem imagem no painel, imagem apagada ou URL expirada) e
                // bloqueou a jornada #4 sem imagem nenhuma (log1, 24/11/2026).
                // Quem decide é a leitura do painel: procura URLs de imagem
                // (.png/.jpg, ibb.co, catbox, <img src>) nas datas da jornada.
                console.log('ZOE Clash: marca local diz que a jornada #' + localMark.round + ' já foi publicada — a confirmar no painel');
            }
            const existingCheck = await checkExistingClashPost(sport, ourId, scheduleData,
                { requiredBoard: boardNameForSetting(clashCfg.boardType) });
            if (existingCheck.status === 'unknown') {
                flowOutcome = 'error-check-unavailable';
                addFlowFailure('existing-check', 'Não foi possível confirmar se a jornada já foi publicada');
                if (statusEl) statusEl.innerHTML = '<span style="color:#f44336;font-weight:bold">Bloqueado por segurança</span><br><span style="font-size:11px;color:#aaa">Não foi possível ler o painel para confirmar se a jornada já foi publicada. Nada foi enviado.</span>';
                console.log('ZOE Clash: verificação indisponível — nada publicado por segurança');
                retryAutoRunLater(5 * 60 * 1000, 'verificação indisponível');
                return;
            }
            if (existingCheck.status === 'found') {
                existingRound = existingCheck.round;
                console.log('ZOE Clash: imagem já existente em ' + (existingCheck.board || 'painel') + ' — jornada #' + existingRound);
            } else {
                clashPanelClearAt = Date.now();
                // Painel lido e sem imagem: a marca local desta jornada está
                // errada — limpar para não bloquear as próximas execuções.
                if (localMark && Number(localMark.round) === Number(scheduleData.round)) {
                    clearClashPostedMark(sport);
                    console.log('ZOE Clash: marca local da jornada #' + localMark.round + ' removida (painel sem imagem) — a publicar');
                }
            }
            logTiming('checkExistingClashPost');
            if (existingRound) {
                flowOutcome = 'skipped-existing-round';
                showRoundAlreadyGenerated(statusEl, existingRound);
                console.log('ZOE Clash: jornada #' + existingRound + ' ja postada');
                if (!flowLogContext.pageInfo) {
                    flowLogContext.pageInfo = {
                        round: existingRound,
                        season: (scheduleData && scheduleData.season) || '',
                        division: (scheduleData && scheduleData.division) || '',
                        rival: (scheduleData && scheduleData.rivalName) || ''
                    };
                }
                if (autoRun) await scheduleAutoRun(sport, existingRound);
                return;
            }
        }

        logTiming('autorizacao');
        if (webAppUrl) {
            let founder = '';
            let president = '';
            const founderKey = 'zoe_founder_' + sport;
            const presKey = 'zoe_president_' + sport;
            founder = GM_getValue(founderKey, '');
            president = GM_getValue(presKey, '');
            if (founder && president) {
                console.log('ZOE Clash: founder/president em cache — founder =', founder, '| president =', president);
            } else {
                if (statusEl) statusEl.textContent = t('extractingFederationData');
                try {
                    const detailUrl = 'https://www.managerzone.com/?p=federations&id=' + ourId + '&changesport=' + sport + '&_nocache=' + Date.now();
                    console.log('ZOE Clash: a buscar detalhes da federação de:', detailUrl);
                    const detailHtml = await new Promise((resolve, reject) => {
                        GM_xmlhttpRequest({
                            method: 'GET',
                            url: detailUrl,
                            onload: (r) => { console.log('ZOE Clash: detalhes da fed', ourId, '— tamanho HTML:', r.responseText.length); resolve(r.responseText); },
                            onerror: () => reject(),
                            ontimeout: () => reject()
                        });
                    });
                    const fedUsers = extractFederationUsernames(detailHtml);
                    founder = fedUsers.length > 0 ? fedUsers[0] : '';
                    president = fedUsers.length > 1 ? fedUsers[1] : '';
                    console.log('ZOE Clash: detalhes da federação extraidos — founder =', founder, '| president =', president);
                    if (founder && president) {
                        GM_setValue(founderKey, founder);
                        GM_setValue(presKey, president);
                        console.log('ZOE Clash: founder/president guardados em cache');
                    }
                } catch(e) {
                    console.error('ZOE Clash: erro ao buscar detalhes da federação:', e.message);
                }
            }
            const currentUser = detectCurrentUser();
            console.log('ZOE Clash: postFederationData — fedId =', ourId, '| founder =', founder, '| president =', president, '| sport =', sport, '| currentUser =', currentUser);
            await postFederationData(ourId, founder, president, sport, currentUser || '');

            if (statusEl) statusEl.textContent = t('checkingPermissions');
            const currentUser2 = detectCurrentUser();
            if (!currentUser2) {
                flowOutcome = 'error-no-username';
                addFlowFailure('username', 'Username não detetado');
                if (statusEl) statusEl.innerHTML = '<span style="color:#f44336;font-weight:bold">' + t('errorNoUsername') + '</span>';
                return;
            }
            const data = await fetchAuthorizedUsersFromWebApp(sport, ourId);
            const authorizedUsers = data.users || [];
            const blacklist = data.blacklist || [];
            console.log('ZOE Clash: usernames para fed', ourId, ':', authorizedUsers, '| blacklist:', blacklist);
            if (blacklist.includes(currentUser2.toLowerCase())) {
                console.warn('ZOE Clash: [' + currentUser2 + '] está na blacklist mas a verificação de permissões está desativada — a continuar');
            }
            if (!authorizedUsers.includes(currentUser2.toLowerCase())) {
                console.warn('ZOE Clash: [' + currentUser2 + '] não está na lista de autorizados mas a verificação de permissões está desativada — a continuar');
            }
            console.log('ZOE Clash: utilizador autorizado:', currentUser2);
        }
        let rivalId = scheduleData && scheduleData.rivalId ? scheduleData.rivalId : null;
        let rivalName = scheduleData && scheduleData.rivalName ? scheduleData.rivalName : '';
        if (flowLogContext) flowLogContext.rivalId = rivalId || null;
        if (!rivalId && ourId) {
            if (statusEl) statusEl.textContent = t('detectingRival');
            console.log('ZOE Clash: sem rivalId do calendário, a buscar rival específico da jornada #' + (scheduleData ? scheduleData.round : '?'));

            // Se não tiver cid do scheduleData, tentar obter da página de league
            let cid = scheduleData && scheduleData.cid ? scheduleData.cid : null;
            if (!cid) {
                console.log('ZOE Clash: sem cid no scheduleData, a tentar obter da página de league');
                const leagueUrl = 'https://www.managerzone.com/?p=federations&sub=league&changesport=' + sport + '&fid=' + ourId + '&_nocache=' + Date.now();
                console.log('ZOE Clash: a buscar página de league:', leagueUrl);
                const leagueHtml = await new Promise((resolve) => {
                    GM_xmlhttpRequest({
                        method: 'GET', url: leagueUrl, timeout: 15000,
                        onload: (r) => resolve(r.responseText || ''),
                        onerror: () => resolve(''), ontimeout: () => resolve('')
                    });
                });
                console.log('ZOE Clash: league HTML length =', leagueHtml ? leagueHtml.length : 0);
                if (leagueHtml && leagueHtml.length > 1000) {
                    // Primeiro, mostrar amostra do HTML para entender o formato
                    console.log('ZOE Clash: amostra do HTML da league (primeiros 1000 chars):', leagueHtml.substring(0, 1000));

                    // Procurar pelo round específico no HTML - tentar diferentes formatos
                    const roundLabel = 'Jornada ' + (scheduleData ? scheduleData.round : 1);
                    const roundIdx = leagueHtml.indexOf(roundLabel);
                    console.log('ZOE Clash: a procurar roundLabel =', roundLabel, 'encontrado em índice =', roundIdx);

                    // Se não encontrar o formato simples, tentar encontrar qualquer "Jornada X"
                    let contextStart = roundIdx;
                    if (roundIdx < 0) {
                        const simpleRegex = /Jornada\s+\d+/i;
                        const simpleMatch = leagueHtml.match(simpleRegex);
                        if (simpleMatch) {
                            contextStart = simpleMatch.index;
                            console.log('ZOE Clash: round encontrado com formato simples em índice =', contextStart, ':', simpleMatch[0]);
                        }
                    }

                    // Se ainda não encontrar, tentar com diferentes formatos de data
                    if (contextStart < 0) {
                        const dateFormats = [
                            /Jornada\s+\d+\s*-\s*\d{1,2}-\d{1,2}-\d{4}/i,
                            /Jornada\s+\d+\s*-\s*\d{1,2}\/\d{1,2}\/\d{4}/i,
                            /Jornada\s+\d+\s*-\s*\w+\s+\d{1,2}\s*,\s*\d{4}/i
                        ];
                        for (const df of dateFormats) {
                            const match = leagueHtml.match(df);
                            if (match) {
                                contextStart = match.index;
                                console.log('ZOE Clash: round encontrado com formato de data em índice =', contextStart, ':', match[0]);
                                break;
                            }
                        }
                    }

                    if (contextStart >= 0) {
                        const context = leagueHtml.substring(contextStart, contextStart + 2000);
                        console.log('ZOE Clash: contexto do round (primeiros 500 chars):', context.substring(0, 500));
                        const cidMatch = context.match(/sub=clash[&?]cid=(\d+)/);
                        if (cidMatch) {
                            cid = cidMatch[1];
                            console.log('ZOE Clash: cid obtido da página de league para jornada #' + (scheduleData ? scheduleData.round : 1) + ':', cid);
                        } else {
                            console.log('ZOE Clash: cid não encontrado no contexto do round');
                        }
                    } else {
                        console.log('ZOE Clash: roundLabel não encontrado no HTML da league');
                    }
                } else {
                    console.log('ZOE Clash: HTML da league vazio ou muito pequeno');
                }
            }

            if (cid) {
                // Buscar a página específica do clash para esta jornada
                const clashUrl = 'https://www.managerzone.com/?p=federations&sub=clash&cid=' + cid + '&changesport=' + sport + '&_nocache=' + Date.now();
                console.log('ZOE Clash: a buscar clash específico da jornada:', clashUrl);
                const clashHtml = await new Promise((resolve) => {
                    GM_xmlhttpRequest({
                        method: 'GET', url: clashUrl, timeout: 15000,
                        headers: { 'Referer': 'https://www.managerzone.com/?p=federations&sub=clash&changesport=' + sport },
                        onload: (r) => resolve(r.responseText || ''),
                        onerror: () => resolve(''), ontimeout: () => resolve('')
                    });
                });
                console.log('ZOE Clash: clash HTML length =', clashHtml ? clashHtml.length : 0);
                if (clashHtml && clashHtml.length > 200) {
                    const rival = extractRivalFedId(ourId, clashHtml);
                    if (rival) {
                        rivalId = rival;
                        console.log('ZOE Clash: rival obtido da página específica do Clash (cid=' + cid + ') =', rivalId);
                    } else {
                        console.log('ZOE Clash: não foi possível extrair rival do HTML do clash específico');
                    }
                } else {
                    console.log('ZOE Clash: HTML do clash específico vazio ou muito pequeno');
                }
            } else {
                console.log('ZOE Clash: não foi possível obter cid para a jornada específica');
            }
        }

        // Se ainda não tiver rivalId, tentar buscar da página geral do Clash
        if (!rivalId) {
            console.log('ZOE Clash: a tentar obter rival da página geral do Clash');
            const clashUrl = 'https://www.managerzone.com/?p=federations&sub=clash&changesport=' + sport + '&_nocache=' + Date.now();
            const clashHtml = await new Promise((resolve) => {
                GM_xmlhttpRequest({
                    method: 'GET', url: clashUrl, timeout: 15000,
                    headers: { 'Referer': 'https://www.managerzone.com/?p=federations&sub=clash&changesport=' + sport },
                    onload: (r) => resolve(r.responseText || ''),
                    onerror: () => resolve(''), ontimeout: () => resolve('')
                });
            });
            if (clashHtml && clashHtml.length > 200) {
                const rival = extractRivalFedId(ourId, clashHtml);
                if (rival) {
                    rivalId = rival;
                    console.log('ZOE Clash: rival obtido da página geral do Clash =', rivalId);
                }
            }
        }

        console.log('ZOE Clash: rivalId =', rivalId, '| rivalName =', rivalName);
        if (flowLogContext) flowLogContext.rivalId = rivalId || null;
        if (!rivalId) {
            flowOutcome = 'error-no-rival';
            addFlowFailure('rival', 'Rival não detetado');
            if (statusEl) statusEl.innerHTML = '<span style="color:#f44336;font-weight:bold">' + t('errorNoFederation') + '</span>';
            return;
        }
        if (statusEl) statusEl.textContent = t('fetchingClashData');
        const clashSettings = getClashSettings(sport);
        if (clashSettings.autoChineseSwitch && !rivalName) {
            const rivalLinks = document.querySelectorAll('.clash-standings .fed_link');
            for (const link of rivalLinks) {
                const m = link.href.match(/fid=(\d+)/);
                if (m && m[1] === rivalId) { rivalName = link.textContent.trim(); break; }
            }
        }
        if (clashSettings.autoChineseSwitch && rivalName && /[\u4e00-\u9fff]/.test(rivalName)) {
            console.log('ZOE Clash: rival chinês detetado ("' + rivalName + '"), a mudar para Mostrar: Usuários');
            clashSettings.showUsers = true;
        }
        // Outro dispositivo já gerou a tabela desta jornada: o adversário está
        // guardado na aba Sync. Só se usa quando o calendário/API não o deu.
        if (!rivalName && scheduleData && scheduleData.round) {
            const syncRival = await getSyncRivalForRound(sport, scheduleData.round);
            if (syncRival) {
                rivalName = syncRival;
                scheduleData.rivalName = syncRival;
                console.log('ZOE Clash: adversário recuperado da aba Sync =', syncRival);
            }
        }
        const now = Date.now();
        const thirtyDaysAgo = now - (30 * 24 * 60 * 60 * 1000);
        console.log('ZOE Clash: desporto detectado =', sport, '| URL =', window.location.href);
        const apiUrl = 'https://statsxente.com/MZ1/Functions/loadClashMatcher.php?fid=' + ourId + '&fid1=' + rivalId + '&idioma=PORTUGUES&divisa=EUR&sport=' + sport + '&type=' + clashSettings.clashType + '&start_date=' + thirtyDaysAgo + '&final_date=' + now + '&limit=3&teams_offered=' + (clashSettings.clashType === 'offer' ? clashSettings.teamsOffered : 0);
        console.log('ZOE Clash: API URL =', apiUrl);
        logTiming('antesAPI');
        // TESTE TEMPORÁRIO — APAGAR DEPOIS: força o caminho do fallback
		// (Teste) const apiResult = { html: '', timedOut: true, error: null };
		const apiResult = await fetchStatsxenteTable(apiUrl, 'API');
        let tableHtml = apiResult.html;
        if (apiResult.error && !apiResult.timedOut) {
            flowOutcome = 'error-api';
            addFlowFailure('api', apiResult.error.message);
            console.error('ZOE Clash: erro ao buscar dados:', apiResult.error.message);
            if (statusEl) statusEl.innerHTML = '<span style="color:#f44336">Erro: ' + apiResult.error.message + '</span>';
            return;
        }
        if (apiResult.timedOut) {
            console.log('ZOE Clash: API statsxente sem resposta válida em ' + STATSXENTE_MAX_ATTEMPTS + ' tentativas de ' + (STATSXENTE_TIMEOUT_MS / 1000) + 's — a seguir para o fallback');
        } else if (!tableHtml || tableHtml.trim().length === 0) {
            flowOutcome = 'error-empty-api';
            addFlowFailure('api', 'Resposta vazia do statsxente');
            console.error('ZOE Clash: resposta vazia da API');
            if (statusEl) statusEl.innerHTML = '<span style="color:#f44336">Resposta vazia do statsxente.</span>';
            return;
        }
        if (tableHtml.trim().length < 500 || !/<tr[\s>]/i.test(tableHtml) || (tableHtml.match(/<tr[\s>]/gi) || []).length < 3) {
            console.error('ZOE Clash: API sem dados de jogos, length =', tableHtml.trim().length);
            const storedIds = getFedIdStorage();
            const info = '<br><br><span style="font-size:11px;color:#aaa">IDs guardados — Futebol: <b style="color:#e94560">' + (storedIds.soccer || 'nenhum') + '</b> | Hoquei: <b style="color:#e94560">' + (storedIds.hockey || 'nenhum') + '</b></span>';
            // FALLBACK: usar a interseção das tabelas #standings (prev=1 ∩ atual) para corrigir o ourId.
            // Só a interseção prova alguma coisa (o fid que aparece nas duas jornadas). O rival da página
            // geral do Clash NÃO é específico da jornada (já veio 2743 quando o calendário dizia 558),
            // por isso o rivalId do calendário é mantido e nunca é substituído por esse.
            // Se não houver fid em comum, manter o erro.
            let fb = null;
            try { fb = await resolveOurFedIdViaStandings(sport); }
            catch (fbe) { console.error('ZOE Clash: erro no fallback standings:', fbe.message); }
            let fbOurId = (fb && fb.ourId) ? fb.ourId : null;
            if (!fbOurId) {
                // Caminho da 1.2.6.8: as tabelas do Clash não deram fids — identificar a nossa
                // federação diretamente em ?p=federations e tentar gerar a imagem na mesma.
                console.log('ZOE Clash: fallback standings sem fids — a tentar identificar a nossa federação em ?p=federations');
                try { fbOurId = await fetchOurFedIdFromFederationsPage(sport); }
                catch (fpe) { console.error('ZOE Clash: erro no fallback ?p=federations:', fpe.message); }
            }
            if (fbOurId) {
                if (fbOurId !== ourId) {
                    ourId = fbOurId;
                    saveOurFedId(ourId);
                    console.log('ZOE Clash: fallback match — ourId corrigido =', ourId);
                } else {
                    console.log('ZOE Clash: fallback match — ourId confirmado =', ourId);
                }
                if (fb && fb.rivalId && fb.rivalId !== rivalId) {
                    console.log('ZOE Clash: fallback match — rival da página geral do Clash (' + fb.rivalId + ') ignorado; mantém o rival do calendário (' + rivalId + ')');
                }
                if (statusEl) statusEl.textContent = 'Fallback: IDs confirmados (ourId=' + ourId + ', rivalId=' + rivalId + '), a gerar imagem...';
                const apiUrl2 = 'https://statsxente.com/MZ1/Functions/loadClashMatcher.php?fid=' + ourId + '&fid1=' + rivalId + '&idioma=PORTUGUES&divisa=EUR&sport=' + sport + '&type=' + clashSettings.clashType + '&start_date=' + thirtyDaysAgo + '&final_date=' + now + '&limit=3&teams_offered=' + (clashSettings.clashType === 'offer' ? clashSettings.teamsOffered : 0);
                console.log('ZOE Clash: fallback match — nova API URL =', apiUrl2);
                const fbResult = await fetchStatsxenteTable(apiUrl2, 'fallback API');
                const tableHtml2 = fbResult.html;
                if (statsxenteTableHasGames(tableHtml2)) {
                    tableHtml = tableHtml2;
                    if (statusEl) statusEl.textContent = t('generatingImage');
                    logTiming('fallbackDadosAPI');
                    // continuar para a geração de imagem/upload/publicação abaixo (sem return)
                } else if (fbResult.error) {
                    flowOutcome = 'error-api-fallback';
                    addFlowFailure('api-fallback', fbResult.error.message);
                    console.error('ZOE Clash: erro no fallback API:', fbResult.error.message);
                    if (statusEl) statusEl.innerHTML = '<span style="color:#f44336">' + t('noGamesFound') + '</span>' + info;
                    return;
                } else {
                    flowOutcome = 'error-no-games';
                    addFlowFailure('api-fallback', 'Fallback API sem jogos');
                    console.log('ZOE Clash: fallback match mas a API continua sem jogos — manter erro');
                    if (statusEl) statusEl.innerHTML = '<span style="color:#f44336">' + t('noGamesFound') + '</span>' + info;
                    return;
                }
            } else {
                flowOutcome = 'error-no-games';
                addFlowFailure('no-games', 'Sem jogos (sem match no fallback)');
                console.log('ZOE Clash: fallback — sem fids nas tabelas do Clash e sem fid em ?p=federations — manter erro');
                if (statusEl) statusEl.innerHTML = '<span style="color:#f44336">' + t('noGamesFound') + '</span>' + info;
                return;
            }
        }
        if (statusEl) statusEl.textContent = t('generatingImage');
        logTiming('dadosAPI');
        // Guarda os pares do matcher (quem enfrenta quem) para a janela
        // "Desafio" saber se o adversário clicado é o que nos foi atribuído.
        // É independente do template: corre mesmo sem *image_stats*.
        try {
            const matcherPairs = extractClashPairs(tableHtml);
            if (matcherPairs.length > 0) {
                // Sem await: o fluxo não espera pelo deadline só para gravar os pares.
                void saveClashPairings(sport, ourId, rivalId, scheduleData ? scheduleData.round : null, matcherPairs)
                    .catch(function(e) { console.warn('ZOE Clash: erro ao guardar pares do matcher:', e && e.message); });
            } else {
                console.log('ZOE Clash: matcher sem pares — pares guardados não foram substituídos');
            }
        } catch(e) { console.warn('ZOE Clash: erro ao guardar pares do matcher:', e.message); }
                console.log('ZOE Clash: a preparar screenshot do HTML do statsxente');
        const usePlainImage = /\*image\*/.test(clashSettings.guestbookTemplate || '');
        const useStatsImage = /\*image_stats\*/.test(clashSettings.guestbookTemplate || '');
        let statsData = null;
        if (useStatsImage) {
            try {
                let rivalFedName = rivalName || 'Rival';
                const teamsData = extractClashTeamsData(tableHtml);
                const ourTeams = teamsData.ourTeams;
                const rivalTeams = teamsData.rivalTeams;
                let ourPdD = null;
                let rivalPdD = null;
                try {
                    const divParts = scheduleData && scheduleData.division ? scheduleData.division.split('.') : [];
                    const lev = (scheduleData && scheduleData.lev) ? scheduleData.lev : (divParts[0] || null);
                    const dvi = (scheduleData && scheduleData.dvi) ? scheduleData.dvi : (divParts[1] || null);
                    const divHtml = await fetchDivisionTable(sport, lev, dvi);
                    ourPdD = extractPdDFromDivision(divHtml, ourId);
                    rivalPdD = extractPdDFromDivision(divHtml, rivalId);
                } catch(e) { console.warn('ZOE Clash: PdD não disponível:', e.message); }
                const ourEloSumDebug = ourTeams.reduce((s, t) => s + t.elo, 0);
                const rivalEloSumDebug = rivalTeams.reduce((s, t) => s + t.elo, 0);
                const ourLmvSumDebug = ourTeams.reduce((s, t) => s + t.lmv, 0);
                const rivalLmvSumDebug = rivalTeams.reduce((s, t) => s + t.lmv, 0);
                console.log('ZOE Clash: stats debug — fids:', ourId + '/' + rivalId,
                    '| equipas:', ourTeams.length + '/' + rivalTeams.length,
                    '| ELO soma:', ourEloSumDebug.toFixed(2) + '/' + rivalEloSumDebug.toFixed(2),
                    '| LMV soma:', ourLmvSumDebug + '/' + rivalLmvSumDebug,
                    '| PdD:', ourPdD + '/' + rivalPdD);
                statsData = calculateCombinedScore(ourTeams, rivalTeams, ourPdD, rivalPdD,
                    scheduleData ? scheduleData.round : null);
                statsData.rivalName = rivalFedName;
                console.log('ZOE Clash: stats calculados — prob:', formatProbability(statsData.probability) + '%, diff:', statsData.difficulty,
                    '| bruto:', formatProbability(statsData.rawProbability) + '%',
                    '| jornada:', statsData.round,
                    '| pesos ELO/LMV/PdD:', statsData.weights.elo + '%/' + statsData.weights.lmv + '%/' + statsData.weights.pdd + '%',
                    '| fatores ELO/LMV/PdD:', statsData.eloFactor + '%/' + statsData.lmvFactor + '%/' + statsData.pddFactor + '%');
            } catch(e) { console.warn('ZOE Clash: erro ao gerar stats:', e.message); }
        }
        const doc = unsafeWindow.document;
        const container = doc.createElement('div');
        const sizeMap = { small: 500, normal: 700, large: 900, xlarge: 1200, xxlarge: 1500 };
        const containerWidth = sizeMap[clashSettings.imgSize] || 700;
        container.style.cssText = 'position:fixed;top:-9999px;left:-9999px;width:' + containerWidth + 'px;z-index:99999;background:#fff';
        container.innerHTML = '<link href="https://fonts.googleapis.com/css?family=Roboto&family=Righteous&family=Sintony&display=swap" rel="stylesheet"><div style="padding:10px"><h3 style="margin:0 0 8px;color:#333;font-family:Arial,sans-serif">Clash Matcher: ' + ourId + ' vs ' + rivalId + '</h3>' + tableHtml + '</div>';
                container.querySelectorAll('script').forEach(el => el.remove());
        doc.body.appendChild(container);
        container.querySelectorAll('meta[http-equiv="refresh"]').forEach(el => el.remove());
        const flagImgs = container.querySelectorAll('img');
        const flagPromises = [];
        flagImgs.forEach(img => {
            const src = img.getAttribute('src');
            if (src && src.startsWith('../')) {
                const absUrl = 'https://statsxente.com/MZ1/' + src.substring(3);
                flagPromises.push(new Promise(resolve => {
                    GM_xmlhttpRequest({
                        method: 'GET', url: absUrl, responseType: 'arraybuffer',
                        onload: (r) => {
                            if (r.status === 200 && r.response && r.response.byteLength > 0) {
                                const bytes = new Uint8Array(r.response);
                                let binary = '';
                                for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]);
                                img.src = 'data:image/png;base64,' + unsafeWindow.btoa(binary);
                            }
                            resolve();
                        },
                        onerror: () => resolve(), ontimeout: () => resolve()
                    });
                }));
            }
        });
        await Promise.all(flagPromises);
        if (clashSettings.showUsers) {
            container.querySelectorAll('.user_team, .user_rival').forEach(el => { el.style.display = ''; });
            container.querySelectorAll('.name_team, .name_rival').forEach(el => { el.style.display = 'none'; });
        }
        const table = container.querySelector('table');
        if (table) {
            table.style.setProperty('width', clashSettings.tableWidth + '%', 'important');
            const hideCols = [];
            if (!clashSettings.showTeams) { hideCols.push(0,1,2,3,4); }
            if (!clashSettings.showElo) { hideCols.push(5,6,7); }
            if (!clashSettings.showLmv) { hideCols.push(8,9); }
            if (!clashSettings.showStats) { hideCols.push(10,11); }
            console.log('ZOE Clash: hideCols =', JSON.stringify(hideCols), '| table class:', table.className);
            const allTrs = table.querySelectorAll('tr');
            allTrs.forEach((tr, trIdx) => {
                if (tr.classList.contains('zoe-stats-header')) { console.log('ZOE Clash: row ' + trIdx + ' = stats-header (skipped)'); return; }
                const cells = tr.querySelectorAll('th, td');
                console.log('ZOE Clash: row ' + trIdx + ' cells=' + cells.length + ' tag=' + (cells[0] ? cells[0].tagName : '?'));
                cells.forEach((cell, i) => { if (hideCols.includes(i)) cell.style.display = 'none'; });
            });
        }
                console.log('ZOE Clash: container com HTML statsxente appendado');
        try {
            try { await doc.fonts.ready; } catch(e) {}
            const imgs = container.querySelectorAll('img');
            await Promise.all([...imgs].map(img => img.complete ? Promise.resolve() : new Promise(r => { img.onload = r; img.onerror = r; })));
            const target = container.querySelector('.show444') || container.querySelector('table') || container;
            const elemW = target.offsetWidth;
            const elemH = target.offsetHeight;
            console.log('ZOE Clash: tableWidth=' + clashSettings.tableWidth + '% imgSize=' + clashSettings.imgSize + ' containerWidth=' + containerWidth, 'target =', target.tagName, 'offset =', elemW, 'x', elemH);
            let imgUrlPlain = null;
            let imgUrlStats = null;
            if (usePlainImage) {
                console.log('ZOE Clash: a gerar imagem SEM stats header');
                const canvasPlain = await html2canvas(target, { backgroundColor: '#ffffff', scale: clashSettings.imgScale || 1, logging: false, useCORS: true });
                console.log('ZOE Clash: canvas plain pronto =', canvasPlain.width, 'x', canvasPlain.height);
                const dataUrlPlain = canvasPlain.toDataURL('image/png');
                const b64Plain = dataUrlPlain.split(',')[1];
                const binPlain = atob(b64Plain);
                const arrPlain = new Uint8Array(binPlain.length);
                for (let i = 0; i < binPlain.length; i++) arrPlain[i] = binPlain.charCodeAt(i);
                const blobPlain = new Blob([arrPlain], { type: 'image/png' });
                if (!blobPlain || blobPlain.size < 100) throw new Error('Imagem demasiado pequena (' + blobPlain.size + ' bytes)');
                if (canvasPlain.height < 50) throw new Error('Tabela demasiado pequena (' + canvasPlain.width + 'x' + canvasPlain.height + ') - nenhum jogo encontrado');
                const clashFileNamePlain = buildClashFileName(clashSettings);
                imgUrlPlain = await uploadImage(blobPlain, clashSettings.imgExpiration, clashFileNamePlain);
                flowImageGenerated = true;
                flowImageUrls.plain = imgUrlPlain;
                console.log('ZOE Clash: upload plain concluido =', imgUrlPlain);
                logTiming('screenshotPlain');
                if (!autoRun) {
                    const img = doc.createElement('img');
                    img.src = dataUrlPlain;
                    img.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);z-index:999999;max-width:90vw;max-height:90vh;border:3px solid #fff;background:#000';
                    doc.body.appendChild(img);
                    const overlay = doc.createElement('div');
                    overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.8);z-index:999998';
                    overlay.onclick = () => { img.remove(); overlay.remove(); };
                    doc.body.appendChild(overlay);
                    console.log('ZOE Clash: imagem mostrada no ecra (clicar para fechar)');
                }
            }
            if (useStatsImage && statsData) {
                const mainTable = container.querySelector('table.show444') || container.querySelector('table');
                if (mainTable) {
                    // Número real de colunas da tabela (somando colspans), para o
                    // cabeçalho de uma só célula ocupar a largura toda.
                    let headerCols = 0;
                    mainTable.querySelectorAll('tr').forEach(tr => {
                        let n = 0;
                        tr.querySelectorAll('th, td').forEach(cell => {
                            n += parseInt(cell.getAttribute('colspan'), 10) || 1;
                        });
                        if (n > headerCols) headerCols = n;
                    });
                    const headerHtml = generateStatsHeaderHTML(statsData.rivalName, statsData, headerCols || 12,
                        (scheduleData && scheduleData.allRounds && scheduleData.allRounds.length) || 11);
                    const thead = mainTable.querySelector('thead');
                    if (thead) {
                        thead.insertAdjacentHTML('afterbegin', headerHtml);
                        console.log('ZOE Clash: stats <tr> inserido no <thead>');
                    } else {
                        const firstTr = mainTable.querySelector('tr');
                        if (firstTr) firstTr.insertAdjacentHTML('beforebegin', headerHtml);
                        console.log('ZOE Clash: stats <tr> inserido antes do primeiro <tr>');
                    }
                    // Totais de ELO/LMV no fim da tabela — apenas nesta imagem
                    // (a imagem *image* já foi gerada acima, sem esta linha).
                    const totalsHiddenCols = [];
                    if (!clashSettings.showTeams) { totalsHiddenCols.push(0,1,2,3,4); }
                    if (!clashSettings.showElo) { totalsHiddenCols.push(5,6,7); }
                    if (!clashSettings.showLmv) { totalsHiddenCols.push(8,9); }
                    if (!clashSettings.showStats) { totalsHiddenCols.push(10,11); }
                    if (appendClashTotalsRow(mainTable, totalsHiddenCols)) {
                        console.log('ZOE Clash: linha TOTAL (ELO/LMV) adicionada à imagem stats');
                    } else {
                        console.log('ZOE Clash: sem linhas de confronto — linha TOTAL não adicionada');
                    }
                }
                console.log('ZOE Clash: a gerar imagem COM stats header');
                const canvasStats = await html2canvas(target, { backgroundColor: '#ffffff', scale: clashSettings.imgScale || 1, logging: false, useCORS: true });
                console.log('ZOE Clash: canvas stats pronto =', canvasStats.width, 'x', canvasStats.height);
                const dataUrlStats = canvasStats.toDataURL('image/png');
                const b64Stats = dataUrlStats.split(',')[1];
                const binStats = atob(b64Stats);
                const arrStats = new Uint8Array(binStats.length);
                for (let i = 0; i < binStats.length; i++) arrStats[i] = binStats.charCodeAt(i);
                const blobStats = new Blob([arrStats], { type: 'image/png' });
                if (!blobStats || blobStats.size < 100) throw new Error('Imagem stats demasiado pequena (' + blobStats.size + ' bytes)');
                if (canvasStats.height < 50) throw new Error('Tabela stats demasiado pequena (' + canvasStats.width + 'x' + canvasStats.height + ')');
                const clashFileNameStats = buildClashFileName(clashSettings).replace('.png', '_stats.png');
                imgUrlStats = await uploadImage(blobStats, clashSettings.imgExpiration, clashFileNameStats);
                flowImageGenerated = true;
                flowImageUrls.stats = imgUrlStats;
                console.log('ZOE Clash: upload stats concluido =', imgUrlStats);
                logTiming('screenshotStats');
            }
            if (statusEl) statusEl.textContent = t('imageGenerated');
            flowLogContext = { sport: sport, ourId: ourId, rivalId: rivalId, autoRun: !!autoRun, pageInfo: (flowLogContext && flowLogContext.pageInfo) || null, trigger: autoRun ? 'auto' : 'manual' };
            const clashSettings2 = getClashSettings(sport);
            let pageInfo = null;
            if (clashSettings2.guestbookTemplate && clashSettings2.guestbookTemplate.trim()) {
                if (clashSettings2.askBeforePost && !autoRun) {
                    const confirmed = await showConfirmDialog(t('confirmSendToBoard'), true);
                    if (!confirmed) {
                        flowOutcome = 'cancelled-guestbook';
                        console.log('ZOE Clash: utilizador cancelou envio para guestbook');
                        return;
                    }
                }
                                pageInfo = scheduleData ? { round: String(scheduleData.round), season: scheduleData.season || '', division: scheduleData.division || '', rival: scheduleData.rivalName || '' } : extractClashPageInfo();
                console.log('ZOE Clash: [DEBUG] pageInfo construido =', JSON.stringify(pageInfo), '| scheduleData.division =', scheduleData ? JSON.stringify(scheduleData.division) : 'null');
                if (flowLogContext && pageInfo) flowLogContext.pageInfo = { round: pageInfo.round, season: pageInfo.season, division: pageInfo.division, rival: pageInfo.rival };
                const hasImagePlaceholder = /\*image\*/.test(clashSettings2.guestbookTemplate);
                const hasImageStats = /\*image_stats\*/.test(clashSettings2.guestbookTemplate);
                if (hasImagePlaceholder && !imgUrlPlain) addFlowFailure('image', 'Template do guestbook usa *image*, mas a imagem plain não foi gerada');
                if (hasImageStats && !imgUrlStats) addFlowFailure('image', 'Template do guestbook usa *image_stats*, mas a imagem com stats não foi gerada');
                const eloRows = parseClashMatchupTable(tableHtml);
                const eloBlock = buildEloBlock(tableHtml);
                if (eloBlock) console.log('ZOE Clash: bloco ELO/LMV gerado para ' + eloRows.length + ' confrontos');
                let msg = buildGuestbookMessage(clashSettings2.guestbookTemplate, pageInfo, (hasImagePlaceholder && imgUrlPlain) ? imgUrlPlain : null, eloBlock, eloRows, false, (hasImageStats && imgUrlStats) ? imgUrlStats : null);
                console.log('ZOE Clash: guestbook message =', msg);

                // --- Barreira final antes de publicar ---
                // A verificação inicial corre ~1 minuto antes (geração + upload
                // da imagem). Nesse intervalo outra aba pode publicar; foi o que
                // duplicou a imagem em 13/11/2026. Voltar a ler o painel e usar
                // uma trava partilhada entre abas fecha essa janela.
                if (!pageInfo || !pageInfo.round) {
                    flowOutcome = 'error-no-round';
                    addFlowFailure('round', 'Jornada desconhecida — publicação cancelada');
                    if (statusEl) statusEl.innerHTML = '<span style="color:#f44336;font-weight:bold">Publicação cancelada</span><br><span style="font-size:11px;color:#aaa">Jornada desconhecida; nada foi enviado ao painel.</span>';
                    console.log('ZOE Clash: jornada desconhecida — a cancelar publicação');
                    retryAutoRunLater(5 * 60 * 1000, 'jornada desconhecida');
                    return;
                }
                // Só uma marca escrita DEPOIS de o painel ter sido lido sem
                // imagem pode ser de outra aba a publicar agora; uma marca mais
                // antiga é o mesmo indício errado do log1 e não cancela nada.
                const markBefore = TEMP_DISABLE_EXISTING_POST_CHECK ? null : getClashPostedMark(sport);
                if (markBefore && Number(markBefore.round) === Number(pageInfo.round)
                    && (Date.now() - (markBefore.ts || 0)) < CLASH_POST_MARK_TTL_MS
                    && (markBefore.ts || 0) >= clashPanelClearAt) {
                    flowOutcome = 'skipped-existing-round';
                    addFlowFailure('existing-check', 'Jornada ' + pageInfo.round + ' já publicada por outra aba');
                    showRoundAlreadyGenerated(statusEl, pageInfo.round);
                    console.log('ZOE Clash: marca local encontrada imediatamente antes do post — a cancelar');
                    if (autoRun) await scheduleAutoRun(sport, pageInfo.round);
                    return;
                }
                const lateCheckAt = Date.now();
                const lateCheck = await checkExistingClashPost(sport, ourId, scheduleData,
                    { boardType: clashSettings2.boardType, onlyDestination: true });
                if (lateCheck.status !== 'clear' && lateCheck.status !== 'disabled') {
                    if (lateCheck.status === 'found') {
                        flowOutcome = 'skipped-existing-round';
                        showRoundAlreadyGenerated(statusEl, lateCheck.round);
                        console.log('ZOE Clash: imagem encontrada na verificação final (jornada #' + lateCheck.round + ') — a cancelar');
                        if (autoRun) await scheduleAutoRun(sport, lateCheck.round);
                    } else {
                        flowOutcome = 'error-check-unavailable';
                        addFlowFailure('existing-check', 'Verificação final do painel indisponível');
                        if (statusEl) statusEl.innerHTML = '<span style="color:#f44336;font-weight:bold">Bloqueado por segurança</span><br><span style="font-size:11px;color:#aaa">A verificação final do painel falhou. Nada foi enviado.</span>';
                        console.log('ZOE Clash: verificação final indisponível — nada publicado por segurança');
                        retryAutoRunLater(5 * 60 * 1000, 'verificação final indisponível');
                    }
                    return;
                }
                // "Confirmar Mensagem": mostra o TEMPLATE numa caixa editável (com
                // *round*, *image_stats*, *url*) e a "Pré-Vizualização" o texto
                // final; só publica depois de "Enviar". Com o separador em segundo
                // plano nada é publicado (a modal ficaria invisível).
                if (clashSettings2.guestbookConfirm) {
                    if (document.hidden) {
                        flowOutcome = 'deferred-confirm-hidden';
                        addFlowFailure('confirm', 'Confirmação da mensagem pendente: separador em segundo plano');
                        if (statusEl) statusEl.innerHTML = '<span style="color:#ff9800;font-weight:bold">Falta confirmar a mensagem</span><br><span style="font-size:11px;color:#aaa">Nada foi publicado. Corre novamente com o separador visível para confirmar.</span>';
                        console.log('ZOE Clash: confirmação da mensagem pendente e separador em segundo plano — nada publicado');
                        retryAutoRunLater(5 * 60 * 1000, 'confirmação da mensagem pendente');
                        return;
                    }
                    if (statusEl) statusEl.textContent = t('confirmMessageTitle');
                    // A caixa mostra o TEMPLATE (com *round*, *image_stats*, *url*),
                    // como na modal "Editar Publicação no Painel": é o botão
                    // "Pré-Vizualização" que mostra o texto final, já resolvido.
                    const gbRenderMessage = function(tpl) {
                        return buildGuestbookMessage(tpl, pageInfo, (hasImagePlaceholder && imgUrlPlain) ? imgUrlPlain : null, eloBlock, eloRows, false, (hasImageStats && imgUrlStats) ? imgUrlStats : null);
                    };
                    const gbTemplateAtConfirm = String(clashSettings2.guestbookTemplate || '');
                    const gbConfirmed = await showGuestbookConfirmDialog(gbTemplateAtConfirm, getSportAccent(sport), gbRenderMessage);
                    if (!gbConfirmed) {
                        flowOutcome = 'cancelled-guestbook';
                        console.log('ZOE Clash: publicação cancelada na confirmação da mensagem');
                        if (statusEl) statusEl.innerHTML = '<span style="color:#ff9800">Publicação cancelada</span><br><span style="font-size:11px;color:#aaa">Nada foi enviado ao painel.</span>';
                        if (autoRun) await scheduleAutoRun(sport, pageInfo.round);
                        return;
                    }
                    const gbEditedTemplate = String(gbConfirmed.text || '');
                    const gbEditedMsg = gbRenderMessage(gbEditedTemplate);
                    if (!gbEditedMsg.trim()) {
                        flowOutcome = 'error-empty-message';
                        addFlowFailure('confirm', 'Mensagem vazia na confirmação');
                        if (statusEl) statusEl.innerHTML = '<span style="color:#f44336;font-weight:bold">' + t('confirmMessageEmpty') + '</span>';
                        console.log('ZOE Clash: mensagem vazia na confirmação — nada publicado');
                        if (autoRun) await scheduleAutoRun(sport, pageInfo.round);
                        return;
                    }
                    if (gbEditedTemplate !== gbTemplateAtConfirm) {
                        console.log('ZOE Clash: template editado na confirmação (' + gbTemplateAtConfirm.length + ' -> ' + gbEditedTemplate.length + ' caracteres)');
                    }
                    msg = gbEditedMsg;
                    if (gbConfirmed.makeDefault) {
                        const curCfgDefault = getClashConfig(sport) || {};
                        saveClashConfig(sport, Object.assign({}, curCfgDefault, { guestbookTemplate: gbEditedTemplate }));
                        const panelTaDefault = document.querySelector('#zoe-cfg-guestbookTemplate');
                        if (panelTaDefault) panelTaDefault.value = gbEditedTemplate;
                        clashSettings2.guestbookTemplate = gbEditedTemplate;
                        console.log('ZOE Clash: mensagem confirmada guardada como padrão em "Editar Publicação no Painel"');
                    }
                }
                const postLock = await acquireClashPostLock(sport, pageInfo.round);
                if (!postLock) {
                    flowOutcome = 'skipped-parallel-tab';
                    addFlowFailure('lock', 'Outra aba está a publicar esta jornada');
                    if (statusEl) statusEl.innerHTML = '<span style="color:#ff9800">Outra aba está a publicar esta jornada. Nada foi enviado por esta aba.</span>';
                    console.log('ZOE Clash: trava de publicação não obtida — a cancelar');
                    retryAutoRunLater(2 * 60 * 1000, 'outra aba a publicar');
                    return;
                }
                // Reconfirmar com a trava na mão: outra aba pode ter terminado
                // entre a leitura anterior e a aquisição da trava.
                const markLocked = TEMP_DISABLE_EXISTING_POST_CHECK ? null : getClashPostedMark(sport);
                if (markLocked && Number(markLocked.round) === Number(pageInfo.round)
                    && (Date.now() - (markLocked.ts || 0)) < CLASH_POST_MARK_TTL_MS
                    && (markLocked.ts || 0) >= lateCheckAt) {
                    releaseClashPostLock(sport, postLock);
                    flowOutcome = 'skipped-existing-round';
                    addFlowFailure('existing-check', 'Jornada ' + pageInfo.round + ' já publicada por outra aba');
                    console.log('ZOE Clash: marca encontrada após a trava — a cancelar');
                    if (autoRun) await scheduleAutoRun(sport, pageInfo.round);
                    return;
                }
                const guestbookFailure = {};
                const postedOk = await postToGuestbook(msg, sport, clashSettings2.boardType, ourId, guestbookFailure);
                releaseClashPostLock(sport, postLock);
                // Só marcar a jornada como publicada se a mensagem enviada tinha
                // mesmo uma URL de imagem: um post sem imagem não pode bloquear
                // a jornada durante 30 min (foi a origem do log1).
                if (postedOk && !TEMP_DISABLE_EXISTING_POST_CHECK) {
                    if (contentHasImageUrl(msg)) {
                        setClashPostedMark(sport, pageInfo.round);
                    } else {
                        console.log('ZOE Clash: mensagem publicada sem URL de imagem — jornada #' + pageInfo.round + ' não marcada como publicada');
                    }
                }
                flowGuestbookTemplate = clashSettings2 ? (clashSettings2.guestbookTemplate || '') : '';
                flowGuestbookMessage = msg;
                flowGuestbookPosted = postedOk;
                // Tabela publicada no painel: registar na aba Sync para os outros
                // dispositivos saberem que esta jornada já tem imagem.
                if (postedOk && pageInfo && pageInfo.round) {
                    // Aba Sync: Rival (U) = username do adversário do próprio
                    // utilizador nesta jornada (o par dele na tabela) e Rival
                    // (E) = equipa desse adversário. Sem par na tabela, Rival
                    // (E) fica com o nome que o calendário deu, para a coluna
                    // não ficar vazia.
                    const myOpponent = extractMyClashOpponentPair(tableHtml, detectCurrentUser());
                    if (!myOpponent.user && !myOpponent.team) {
                        console.log('ZOE Sync: adversário do utilizador não encontrado na tabela — a usar o rival do calendário (' + (pageInfo.rival || 'sem nome') + ')');
                    }
                    // Federação rival (coluna I da aba Sync): o nome sai da
                    // tabela .clash-standings da página (o tableHtml aqui é a
                    // resposta do statsxente, não a página do Clash). Sem a
                    // página aberta o campo fica vazio e o Apps Script mantém o
                    // que já lá estiver para esta jornada.
                    let syncRivalFedName = '';
                    try { syncRivalFedName = clashRivalFedNameFromPage(rivalId, ourId) || ''; } catch(e) { syncRivalFedName = ''; }
                    void postSyncEvent({
                        sport: sport,
                        fedId: ourId,
                        fedName: (typeof extractOurFedName === 'function' ? extractOurFedName(ourId, sport) : ''),
                        round: pageInfo.round,
                        rivalFed: syncRivalFedName,
                        rivalU: myOpponent.user,
                        rivalE: myOpponent.team || pageInfo.rival || '',
                        ld: false,
                        source: 'panel'
                    });
                }
                if (!postedOk) addFlowFailure('guestbook', guestbookFailure.reason || 'Falha ao publicar no guestbook/painel');
                logTiming('postGuestbook');
                console.log('ZOE Clash: gate do chat | postedOk=' + postedOk + ' | chatToManagers=' + !!clashSettings2.chatToManagers + ' | templateLen=' + String(clashSettings2.chatTemplate || '').length + ' | autoRun=' + !!autoRun + ' | visibility=' + document.visibilityState);
                if (postedOk && clashSettings2.chatToManagers && clashSettings2.chatTemplate && clashSettings2.chatTemplate.trim()) {
                    console.log('ZOE Clash: imagem postada com sucesso, a enviar mensagens do chat aos managers...');
                    flowChatResult = (await executeChatSend(sport, pageInfo, eloRows, ourId)) || { status: 'unknown' };
                    if (flowChatResult && typeof flowChatResult.modalWaitMs === 'number') {
                        flowModalWaitMs = Math.max(0, flowChatResult.modalWaitMs);
                    }
                    if (flowChatResult && Array.isArray(flowChatResult.failures)) {
                        flowChatResult.failures.forEach(f => addFlowFailure('chat-' + (f.stage || 'send'), f.reason, f.name));
                    } else if (flowChatResult && flowChatResult.status === 'error') {
                        addFlowFailure('chat', flowChatResult.message || 'Erro no envio de mensagens do chat');
                    } else if (!flowChatResult || flowChatResult.status === 'unknown') {
                        addFlowFailure('chat', 'Resultado desconhecido no envio de mensagens do chat');
                    }
                    if (flowChatResult && (!Array.isArray(flowChatResult.failures) || !flowChatResult.failures.length)) {
                        if (flowChatResult.status === 'cancelled') {
                            addFlowFailure('chat', flowChatResult.reason || 'Envio de mensagens privadas cancelado pelo utilizador; nenhuma mensagem enviada');
                        } else if (flowChatResult.status === 'none-selected') {
                            addFlowFailure('chat', flowChatResult.reason || 'Nenhum manager selecionado para envio de mensagem privada');
                        } else if (flowChatResult.status === 'done' && !(flowChatResult.sent > 0)) {
                            addFlowFailure('chat', flowChatResult.reason || 'Nenhuma mensagem privada enviada nesta tentativa');
                        }
                    }
                    logTiming('postChat');
                } else if (!postedOk) {
                    flowChatResult = { status: 'guestbook-failed' };
                    console.log('ZOE Chat: imagem não postada, sem envio de mensagens do chat | postedOk=' + postedOk + ' | chatToManagers=' + !!clashSettings2.chatToManagers + ' | templateLen=' + String(clashSettings2.chatTemplate || '').length);
                } else {
                    flowChatResult = { status: 'disabled' };
                    console.log('ZOE Chat: desativado no fluxo | chatToManagers=' + !!clashSettings2.chatToManagers + ' | templateLen=' + String(clashSettings2.chatTemplate || '').length);
                }
            }
            if (autoRun) {
                console.log('ZOE AutoRun: fluxo completo, a reagendar...');
                const usedRound = scheduleData ? scheduleData.round : (pageInfo && pageInfo.round ? parseInt(pageInfo.round) : null);
                await scheduleAutoRun(sport, usedRound);
                logTiming('total');
            }
            flowOutcome = flowFailures.length > 0 ? 'partial' : 'completed';
        } catch(e) {
            flowOutcome = 'error';
            addFlowFailure('flow', e.message);
            console.error('ZOE Clash: erro ao gerar/upload imagem:', e.message);
            if (statusEl) statusEl.innerHTML = '<span style="color:#f44336">Erro imagem: ' + e.message + '</span>';
            void showUploadErrorModal(e.message);
        } finally {
            container.remove();
        }
    } finally {
        // Fluxo terminou (sucesso, erro ou cancelamento): esconder a barra 5s depois,
        // com um pequeno contador decrescente por baixo da mensagem final.
        scheduleStatusAutoHide(5000);
        setPageLock(false);
        if (autoRun) releaseRunLock();
        startClashScreenshotFlow._running = false;
        startClashScreenshotFlow._cooldownUntil = Date.now() + 3000;
        try {
            if (!flowLogContext) {
                flowLogContext = { sport: detectCurrentSport(), ourId: null, rivalId: null, autoRun: !!autoRun, pageInfo: null, trigger: autoRun ? 'auto' : 'manual' };
            }
            const shouldLogFlow = true;
            if (shouldLogFlow) {
                const entries = zoeLogEntriesFor(flowLogStartSeq);
                void sendClashDiagnosticLog({
                    version: SCRIPT_VERSION,
                    timestamp: new Date().toISOString(),
                    username: detectCurrentUser() || '',
                    sport: flowLogContext.sport,
                    ourId: flowLogContext.ourId,
                    rivalId: flowLogContext.rivalId,
                    fedName: (typeof extractOurFedName === 'function' ? extractOurFedName(flowLogContext.ourId || null, flowLogContext.sport) : ''),
                    autoRun: flowLogContext.autoRun,
                    trigger: flowLogContext.trigger || (autoRun ? 'auto' : 'manual'),
                    outcome: flowOutcome,
                    pageInfo: flowLogContext.pageInfo,
                    language: getLanguage(),
                    image: {
                        generated: flowImageGenerated,
                        plain: !!flowImageUrls.plain,
                        stats: !!flowImageUrls.stats,
                        urlPlain: flowImageUrls.plain || null,
                        urlStats: flowImageUrls.stats || null
                    },
                    guestbookPosted: flowGuestbookPosted,
                    guestbookTemplate: flowGuestbookTemplate,
                    guestbookMessageFinal: flowGuestbookMessage,
                    chat: flowChatResult,
                    failures: flowFailures,
                    failureSummary: formatFailureSummary(flowFailures, flowError),
                    error: flowError,
                    durationMs: Math.max(0, (Date.now() - flowStartedAt) - flowModalWaitMs),
                    timings: Object.assign({}, flowTimings, { userWaitMs: flowModalWaitMs }),
                    // Fica no log para se saber que a execução foi feita em modo
                    // de teste (sem verificação de imagens já publicadas).
                    testMode: TEMP_DISABLE_EXISTING_POST_CHECK,
                    userAgent: navigator.userAgent,
                    pageUrl: location.href,
                    entries: entries
                });
            }
        } catch(e) {
            console.warn('ZOE Log: erro ao preparar diagnóstico:', e.message);
        }
    }
    }

    // --- Clash UI ---

    function getChatTestTarget() {
        const current = (typeof detectCurrentUser === 'function' ? detectCurrentUser() : '') || '';
        const isMarl = current.trim().toLowerCase() === 'marl_man_boro';
        return isMarl ? { uid: '6921358', name: 'ruisimoes' } : { uid: '1313869', name: 'marl_man_boro' };
    }

    function injectClashIcon() {
        if (!window.location.search.includes('sub=clash')) return;
        function tryInject() {
            if (document.getElementById('zoe-clash-icon')) return;
            const deadline = document.querySelector('.top-pane__deadline');
            if (!deadline) return false;
            const icon = document.createElement('span');
            icon.id = 'zoe-clash-icon';
            icon.textContent = '📷';
            icon.title = 'Gerar imagem do Clash';
            icon.style.cssText = 'cursor:pointer;font-size:18px;margin:0 3px;filter:grayscale(100%);transition:filter 0.2s';
            icon.onmouseenter = () => icon.style.filter = 'grayscale(0%)';
            icon.onmouseleave = () => icon.style.filter = 'grayscale(100%)';
            icon.onclick = () => startClashScreenshotFlow();
            const gear = document.createElement('span');
            gear.textContent = '⚙';
            gear.title = 'Config Clash';
            const sport = detectCurrentSport();
            const cfg = getClashConfig(sport);
            const needsRed = cfg && cfg.guestbookTemplate && cfg.guestbookTemplate.trim() && !templateHasImageVariable(cfg.guestbookTemplate);
            gear.style.cssText = 'cursor:pointer;font-size:16px;margin:0 3px;filter:grayscale(100%);transition:filter 0.2s' + (needsRed ? ';color:#f44336;filter:none' : '');
            gear.onmouseenter = () => { gear.style.filter = 'none'; };
            gear.onmouseleave = () => { gear.style.filter = needsRed ? 'none' : 'grayscale(100%)'; };
            gear.onclick = (e) => { e.stopPropagation(); showClashSettings(sport); };
            const testBtn = document.createElement('span');
            testBtn.id = 'zoe-chat-test-icon';
            testBtn.textContent = '💬';
            const testTarget = getChatTestTarget();
            testBtn.title = 'Teste Chat (temporário) — envia "Teste Chat" para ' + testTarget.name + ' (uid ' + testTarget.uid + ')';
            testBtn.style.cssText = 'cursor:pointer;font-size:16px;margin:0 3px;filter:grayscale(100%);transition:filter 0.2s;display:none';
            testBtn.onmouseenter = () => { testBtn.style.filter = 'none'; };
            testBtn.onmouseleave = () => { testBtn.style.filter = 'grayscale(100%)'; };
            testBtn.onclick = (e) => { e.stopPropagation(); runSingleChatTest(); };
            const btnRow = document.createElement('div');
            btnRow.style.cssText = 'text-align:center;margin-top:2px';
            btnRow.appendChild(icon);
            btnRow.appendChild(gear);
            // testBtn ocultado — não estamos a utilizar o chat test no momento
            // btnRow.appendChild(testBtn);
            const firstBr = deadline.querySelector('br');
            if (firstBr) {
                firstBr.after(btnRow);
            } else {
                deadline.appendChild(btnRow);
            }
            window._zoeClashGear = gear;
            return true;
        }
        if (!tryInject()) {
            let attempts = 0;
            const timer = setInterval(() => {
                attempts++;
                if (tryInject() || attempts > 40) clearInterval(timer);
            }, 500);
        }
    }

    function updateClashGearColor(sport, cfg) {
        const gear = window._zoeClashGear;
        if (!gear) return;
        const needsRed = cfg && cfg.guestbookTemplate && cfg.guestbookTemplate.trim() && !templateHasImageVariable(cfg.guestbookTemplate);
        if (needsRed) {
            gear.style.color = '#f44336';
            gear.style.filter = 'none';
        } else {
            gear.style.color = '';
            gear.style.filter = 'grayscale(100%)';
        }
    }

    async function testClashScreenshot(sport, cfg) {
        const overlay = document.createElement('div');
        overlay.id = 'zoe-test-overlay';
        overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;z-index:10000004;background:rgba(0,0,0,0.5);display:flex;align-items:center;justify-content:center';
        const statusEl = document.createElement('div');
        statusEl.id = 'zoe-test-status';
        const statusColors = getSportStatusColors(sport);
        statusEl.style.cssText = 'position:relative;z-index:10000005;padding:10px 20px;background:' + statusColors.bg + ';color:' + statusColors.text + ';border:2px solid ' + statusColors.border + ';border-radius:8px;font-family:Arial,sans-serif;font-size:13px;box-shadow:0 4px 12px rgba(0,0,0,0.5);width:50%;max-width:90%;min-width:280px;max-height:90vh;overflow-y:auto;text-align:center';
        statusEl.textContent = '[PRÉ-VIZUALIZAÇÃO] A detetar federações...';
        overlay.appendChild(statusEl);
        document.body.appendChild(overlay);
        const t0 = performance.now();
        const logTiming = (label) => { console.log('ZOE TIMING PRÉ-VIZUALIZAÇÃO: ' + label + ' — ' + (performance.now() - t0).toFixed(0) + 'ms'); };
        const ourId = await fetchOurFedId();
        if (!ourId) { statusEl.textContent = '[PRÉ-VIZUALIZAÇÃO] Erro: Federação não encontrada'; return; }
        const scheduleData = await fetchNextRoundData(sport);
        if (!scheduleData) { statusEl.textContent = '[PRÉ-VIZUALIZAÇÃO] Erro: Calendário não disponível'; return; }
        const rivalId = scheduleData.rivalId;
        if (!rivalId) { statusEl.textContent = '[PRÉ-VIZUALIZAÇÃO] Erro: Rival não detetado'; return; }
        statusEl.textContent = '[PRÉ-VIZUALIZAÇÃO] A buscar dados do Clash...';
        const now = Date.now();
        const thirtyDaysAgo = now - (30 * 24 * 60 * 60 * 1000);
        const apiUrl = 'https://statsxente.com/MZ1/Functions/loadClashMatcher.php?fid=' + ourId + '&fid1=' + rivalId + '&idioma=PORTUGUES&divisa=EUR&sport=' + sport + '&type=' + cfg.clashType + '&start_date=' + thirtyDaysAgo + '&final_date=' + now + '&limit=3&teams_offered=' + (cfg.clashType === 'offer' ? cfg.teamsOffered : 0);
        let tableHtml;
        try {
            tableHtml = await new Promise((resolve, reject) => {
                GM_xmlhttpRequest({ method: 'GET', url: apiUrl, timeout: 15000, onload: (r) => resolve(r.responseText || ''), onerror: () => reject(), ontimeout: () => reject() });
            });
        } catch(e) { statusEl.textContent = '[PRÉ-VIZUALIZAÇÃO] Erro na API statsxente: ' + e.message; return; }
        logTiming('API statsxente');
        const eloRows = parseClashMatchupTable(tableHtml);
        const pageInfo = { round: String(scheduleData.round), season: scheduleData.season || '', division: scheduleData.division || '', rival: scheduleData.rivalName || '', tableHtml };
        // O fluxo real muda para "Mostrar: Utilizadores" quando o nome do rival
        // tem caracteres chineses (opção Auto-switch chinês). A pré-visualização
        // tem de fazer exatamente o mesmo: sem isto mostrava a imagem com os
        // nomes das equipas enquanto a publicada saía com os utilizadores.
        if (cfg.autoChineseSwitch) {
            let cnRivalName = pageInfo.rival;
            if (!cnRivalName) {
                const rivalLinks = document.querySelectorAll('.clash-standings .fed_link');
                for (const link of rivalLinks) {
                    const m = link.href.match(/fid=(\d+)/);
                    if (m && m[1] === String(rivalId)) { cnRivalName = link.textContent.trim(); break; }
                }
            }
            if (cnRivalName && /[\u4e00-\u9fff]/.test(cnRivalName)) {
                console.log('ZOE Clash: pré-visualização — rival chinês detetado ("' + cnRivalName + '"), a mostrar Utilizadores');
                cfg.showUsers = true;
            }
        }
        statusEl.textContent = '[PRÉ-VIZUALIZAÇÃO] A gerar imagem do Clash...';
        // *image* e *image_stats* são imagens diferentes quando aparecem
        // juntas no template: a primeira sem estatísticas, a segunda com
        // cabeçalho e linha TOTAL (é o que o fluxo real publica).
        const previewImages = await renderClashPreviewImages(sport, pageInfo, eloRows, ourId, cfg, scheduleData);
        logTiming('Imagem gerada');
        const hasStatsPlaceholder = /\*elo\*/.test(cfg.guestbookTemplate) || /\*image_stats\*/.test(cfg.guestbookTemplate);
        const eloBlock = hasStatsPlaceholder ? buildEloBlock(tableHtml) : '';
        const msg = buildGuestbookMessage(cfg.guestbookTemplate, pageInfo, previewImages.plainUrl, eloBlock, eloRows, true, previewImages.statsUrl);
        let remaining = 30;
        const countdownEl = document.createElement('div');
        countdownEl.style.cssText = 'margin-top:8px;font-size:12px;color:#ffc107;font-family:monospace';
        countdownEl.textContent = 'Fecha em ' + remaining + 's...';
        let displayMsg = msg || '(template vazio)';
        displayMsg = displayMsg.replace(/\[img\](.*?)\[\/img\]/gs, '<img src="$1" style="max-width:100%;height:auto;border:1px solid #4caf50;border-radius:4px;margin:4px 0;display:block">');
        displayMsg = displayMsg.replace(/https?:\/\/[^\s\[<>"]+/g, (url) => {
            if (url.startsWith('data:image')) return 'https://i.ibb.co/fake-preview.png';
            return url;
        });
        const closeEl = document.createElement('span');
        closeEl.textContent = '×';
        closeEl.style.cssText = 'position:absolute;top:4px;right:8px;cursor:pointer;font-size:18px;line-height:1;color:#999';
        closeEl.onclick = () => overlay.remove();
        const msgEl = document.createElement('div');
        msgEl.innerHTML = displayMsg;
        msgEl.style.cssText = 'max-width:calc(100% - 20px);white-space:pre-wrap;word-break:break-word;margin-top:8px;padding:8px;background:#16213e;border:1px solid #555;border-radius:4px;color:#ddd;font-size:11px;font-family:monospace;text-align:left;overflow-x:auto';
        statusEl.style.position = 'relative';
        statusEl.innerHTML = '[PRÉ-VIZUALIZAÇÃO] Pré-visualização da mensagem exata que será postada:';
        statusEl.style.zIndex = '10000000';
        statusEl.appendChild(closeEl);
        statusEl.appendChild(msgEl);
        statusEl.appendChild(countdownEl);
        console.log('[PRÉ-VIZUALIZAÇÃO] Imagens geradas:', 'plain=' + (previewImages.plainUrl ? 'sim' : 'não'), '| stats=' + (previewImages.statsUrl ? 'sim' : 'não'));
        console.log('[PRÉ-VIZUALIZAÇÃO] Mensagem a postar:', msg);
        const interval = setInterval(() => {
            remaining--;
            if (remaining > 0) {
                countdownEl.textContent = 'Fecha em ' + remaining + 's...';
            } else {
                clearInterval(interval);
                overlay.remove();
            }
        }, 1000);
    }

    // Gera as imagens da pré-visualização conforme os placeholders do template:
    // *image* -> cartão sem estatísticas; *image_stats* -> cartão com cabeçalho
    // e linha TOTAL. Com os dois placeholders são geradas duas imagens
    // diferentes, tal como no fluxo real de publicação.
    async function renderClashPreviewImages(sport, pageInfo, eloRows, ourId, cfg, scheduleData) {
        const template = cfg.guestbookTemplate || '';
        const needsPlain = /\*image\*/.test(template);
        const needsStats = /\*image_stats\*/.test(template);
        let plainUrl = null;
        let statsUrl = null;
        if (needsPlain) {
            const plain = await renderClashImageHTML(sport, pageInfo, eloRows, ourId, cfg, scheduleData, false);
            plainUrl = 'data:image/png;base64,' + plain.canvas.toDataURL('image/png').split(',')[1];
        }
        if (needsStats) {
            const stats = await renderClashImageHTML(sport, pageInfo, eloRows, ourId, cfg, scheduleData, true);
            statsUrl = 'data:image/png;base64,' + stats.canvas.toDataURL('image/png').split(',')[1];
        }
        return { plainUrl, statsUrl };
    }

    async function renderClashImageHTML(sport, pageInfo, eloRows, ourId, cfg, scheduleData, withStats) {
        const doc = unsafeWindow.document;
        const sizeMap = { small: 500, normal: 700, large: 900, xlarge: 1200, xxlarge: 1500 };
        const containerWidth = sizeMap[cfg.imgSize] || 700;
        const docu = unsafeWindow.document;
        const container = docu.createElement('div');
        container.style.cssText = 'position:fixed;top:-9999px;left:-9999px;width:' + containerWidth + 'px;z-index:99999;background:#fff';
        const rivalLinkId = pageInfo.rival ? (String(pageInfo.rival).match(/fid=(\d+)/) || [])[1] : null;
        const rivalId = rivalLinkId || (scheduleData && scheduleData.rivalId) || '?';
        container.innerHTML = '<link href="https://fonts.googleapis.com/css?family=Roboto&family=Righteous&family=Sintony&display=swap" rel="stylesheet"><div style="padding:10px"><h3 style="margin:0 0 8px;color:#333;font-family:Arial,sans-serif">Clash Matcher: ' + ourId + ' vs ' + rivalId + '</h3>' + pageInfo.tableHtml + '</div>';
        container.querySelectorAll('script').forEach(el => el.remove());
        docu.body.appendChild(container);
        try { await docu.fonts.ready; } catch(e) {}
        const imgs = container.querySelectorAll('img');
        await Promise.all([...imgs].map(img => img.complete ? Promise.resolve() : new Promise(r => { img.onload = r; img.onerror = r; })));
        const target = container.querySelector('.show444') || container.querySelector('table') || container;
        if (target) {
            // Mesmo modo de colunas do fluxo real (mostrar utilizadores ou não).
            if (cfg.showUsers) {
                container.querySelectorAll('.user_team, .user_rival').forEach(el => { el.style.display = ''; });
                container.querySelectorAll('.name_team, .name_rival').forEach(el => { el.style.display = 'none'; });
            }
            target.style.setProperty('width', cfg.tableWidth + '%', 'important');
            const hideCols = [];
            if (!cfg.showTeams) { hideCols.push(0,1,2,3,4); }
            if (!cfg.showElo) { hideCols.push(5,6,7); }
            if (!cfg.showLmv) { hideCols.push(8,9); }
            if (!cfg.showStats) { hideCols.push(10,11); }
            const allTrs = target.querySelectorAll('tr');
            allTrs.forEach((tr) => {
                const cells = tr.querySelectorAll('th, td');
                cells.forEach((cell, i) => { if (hideCols.includes(i)) cell.style.display = 'none'; });
            });
            // A pré-visualização tem de mostrar o mesmo cartão que será
            // publicado: com *image_stats* leva o cabeçalho de estatísticas e a
            // linha TOTAL. Quando o template usa os dois placeholders, o
            // chamador renderiza esta função duas vezes (false = *image*,
            // true = *image_stats*), para *image* continuar limpa.
            const wantsStats = (typeof withStats === 'boolean')
                ? withStats
                : /\*image_stats\*/.test(cfg.guestbookTemplate || '');
            if (wantsStats) {
                try {
                    const teamsData = extractClashTeamsData(pageInfo.tableHtml);
                    let ourPdD = null;
                    let rivalPdD = null;
                    try {
                        const divParts = pageInfo.division ? String(pageInfo.division).split('.') : [];
                        const lev = (scheduleData && scheduleData.lev) ? scheduleData.lev : (divParts[0] || null);
                        const dvi = (scheduleData && scheduleData.dvi) ? scheduleData.dvi : (divParts[1] || null);
                        const rivalFid = (scheduleData && scheduleData.rivalId) || null;
                        const divHtml = await fetchDivisionTable(sport, lev, dvi);
                        ourPdD = extractPdDFromDivision(divHtml, ourId);
                        rivalPdD = rivalFid ? extractPdDFromDivision(divHtml, rivalFid) : null;
                    } catch(e) { console.warn('ZOE Clash: pré-visualização sem PdD:', e.message); }
                    const statsData = calculateCombinedScore(teamsData.ourTeams, teamsData.rivalTeams,
                        ourPdD, rivalPdD, pageInfo.round);
                    statsData.rivalName = pageInfo.rival || 'Rival';
                    let headerCols = 0;
                    target.querySelectorAll('tr').forEach(tr => {
                        let n = 0;
                        tr.querySelectorAll('th, td').forEach(cell => {
                            n += parseInt(cell.getAttribute('colspan'), 10) || 1;
                        });
                        if (n > headerCols) headerCols = n;
                    });
                    const totalRounds = (scheduleData && scheduleData.allRounds && scheduleData.allRounds.length) || 11;
                    const headerHtml = generateStatsHeaderHTML(statsData.rivalName, statsData,
                        headerCols || 12, totalRounds);
                    const thead = target.querySelector('thead');
                    if (thead) {
                        thead.insertAdjacentHTML('afterbegin', headerHtml);
                    } else {
                        const firstTr = target.querySelector('tr');
                        if (firstTr) firstTr.insertAdjacentHTML('beforebegin', headerHtml);
                    }
                    appendClashTotalsRow(target, hideCols);
                    console.log('ZOE Clash: pré-visualização com cabeçalho de estatísticas e linha TOTAL');
                } catch(e) {
                    console.warn('ZOE Clash: erro nas estatísticas da pré-visualização:', e.message);
                }
            }
        }
        const canvas = await html2canvas(target, { backgroundColor: '#ffffff', scale: cfg.imgScale || 1, logging: false, useCORS: true });
        docu.body.removeChild(container);
        return { canvas, html: container.innerHTML };
    }

    function showClashSettings(sport) {
        const old = document.getElementById('zoe-clash-settings');
        if (old) { old.remove(); return; }
        const s = getClashSettings(sport);
        const currentLang = getLanguage();
        const sportLabel = sport === 'soccer' ? t('soccer') : t('hockey');
        const accent = sport === 'soccer' ? '#4caf50' : '#2196f3';
        const doc = unsafeWindow.document;
        const panel = doc.createElement('div');
        panel.id = 'zoe-clash-settings';
        panel.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);z-index:9999999;background:#1a1a2e;border:2px solid ' + accent + ';border-radius:10px;padding:16px 10px;font-family:Arial,sans-serif;color:#eee;font-size:13px;width:85%;max-width:460px;max-height:90vh;overflow-y:auto;box-shadow:0 4px 24px rgba(0,0,0,0.7)';

        // Gerar opções de idioma com bandeiras para dropdown customizado
        const langDropdownHtml = Object.keys(TRANSLATIONS).map(lang => {
            const flagUrl = `https://flagcdn.com/w20/${TRANSLATIONS[lang].flag}.png`;
            return `<div class="zoe-lang-option" data-lang="${lang}" style="display:flex;align-items:center;gap:8px;padding:6px 10px;cursor:pointer;transition:background 0.2s"><img src="${flagUrl}" style="width:20px;height:11px;border-radius:1px;"></div>`;
        }).join('');

        let html = '<style>#zoe-clash-settings input[type=checkbox]{width:16px;height:16px}.zoe-lang-dropdown{display:none;position:absolute;top:100%;right:0;z-index:10;background:#1a1a2e;border:1px solid #555;border-radius:4px;margin-top:4px;box-shadow:0 4px 16px rgba(0,0,0,0.5);animation:fadeIn 0.2s ease}.zoe-lang-option:hover{background:#2a3a5e}@keyframes fadeIn{from{opacity:0;transform:translateY(-5px)}to{opacity:1;transform:translateY(0)}}</style>';
        html += '<div style="display:flex;align-items:center;margin-bottom:12px;position:relative">';
        html += '<div style="display:flex;align-items:center;gap:8px;width:100%;justify-content:center">';
        html += `<b style="font-size:14px;color:${accent}">${t('configClash')} ${sportLabel}</b>`;
        html += '</div>';
        html += '<div style="display:flex;align-items:center;gap:8px;position:absolute;right:0">';
        html += `<div style="position:relative"><div id="zoe-cfg-language" style="cursor:pointer;display:flex;align-items:center;gap:4px;padding:4px 8px;border:1px solid #555;border-radius:4px;background:#16213e;transition:border-color 0.2s"><img id="zoe-lang-current-flag" src="https://flagcdn.com/w20/${TRANSLATIONS[currentLang].flag}.png" style="width:20px;height:11px;border-radius:1px;"><span style="font-size:10px;color:#999">▼</span></div>`;
        html += `<div id="zoe-lang-dropdown" class="zoe-lang-dropdown">${langDropdownHtml}</div>`;
        html += '</div>';
        html += '<span id="zoe-clash-cfg-close" style="cursor:pointer;font-size:16px;color:#999;margin-left:8px">&times;</span>';
        html += '</div></div>';

        html += '<div style="display:flex;justify-content:space-between;align-items:flex-end;margin-bottom:12px">';
        html += '<div><div style="font-weight:bold;margin-bottom:6px;color:#ccc">' + t('clashType') + '</div>';
        html += '<select id="zoe-cfg-clashType" style="padding:4px;border:1px solid #555;border-radius:4px;background:#16213e;color:#eee;font-size:12px;width:auto">';
        [
            { value: 'elo', label: t('elo') },
            { value: 'best', label: t('best') },
            { value: 'offer', label: t('offer') }
        ].forEach(o => {
            const selected = s.clashType === o.value ? 'selected' : '';
            html += '<option value="' + o.value + '" ' + selected + '>' + o.label + '</option>';
        });
        html += '</select></div>';
        html += '<div id="zoe-cfg-offer-opts" style="display:' + (s.clashType === 'offer' ? 'block' : 'none') + '"><div style="font-weight:bold;margin-bottom:6px;color:#ccc">' + t('teamsOffered') + '</div>';
        html += '<select id="zoe-cfg-teamsOffered" style="padding:4px;border:1px solid #555;border-radius:4px;background:#16213e;color:#eee;font-size:12px;width:auto">';
        for (let i = 1; i <= 16; i++) {
            const selected = s.teamsOffered === i ? 'selected' : '';
            html += '<option value="' + i + '" ' + selected + '>' + i + '</option>';
        }
        html += '</select></div>';
        html += '<div><div style="font-weight:bold;margin-bottom:6px;color:#ccc">' + t('showUsers') + '</div>';
        html += '<select id="zoe-cfg-showUsers" style="padding:4px;border:1px solid #555;border-radius:4px;background:#16213e;color:#eee;font-size:12px;width:auto">';
        html += '<option value="false"' + (!s.showUsers ? ' selected' : '') + '>' + t('teams') + '</option>';
        html += '<option value="true"' + (s.showUsers ? ' selected' : '') + '>' + t('users') + '</option>';
        html += '</select></div></div>';

        html += '<div style="display:flex;align-items:flex-end;gap:12px;margin-bottom:12px">';
        html += '<div style="flex:1"><div style="font-weight:bold;margin-bottom:6px;color:#ccc">' + t('visibleColumns') + '</div>';
        html += '<div id="zoe-cfg-cols-wrap" style="position:relative;width:200px">';
        html += '<div id="zoe-cfg-cols-trigger" style="padding:4px 8px;border:1px solid #555;border-radius:4px;background:#16213e;color:#eee;font-size:12px;cursor:pointer;min-height:20px"></div>';
        html += '<div id="zoe-cfg-cols-dropdown" style="display:none;position:absolute;top:100%;left:0;right:0;z-index:1;background:#16213e;border:1px solid #555;border-radius:4px;margin-top:2px;max-height:120px;overflow-y:auto">';
        const cols = [
            { key: 'showTeams', label: t('teamsUsers') },
            { key: 'showElo', label: t('showElo') },
            { key: 'showLmv', label: t('showLmv') },
            { key: 'showStats', label: t('pointsMatches') }
        ];
        cols.forEach(c => {
            const checked = s[c.key] !== false ? 'checked' : '';
            html += '<label style="display:flex;align-items:center;padding:4px 8px;cursor:pointer;font-size:12px;color:#eee"><input type="checkbox" class="zoe-cfg-col-cb" value="' + c.key + '" ' + checked + ' style="margin-right:6px">' + c.label + '</label>';
        });
        html += '</div></div></div>';
        html += '<label id="zoe-cfg-ask-label" style="display:flex;align-items:center;gap:6px;font-weight:bold;color:#eee;cursor:pointer;white-space:nowrap"><input type="checkbox" id="zoe-cfg-askBeforePost"' + (s.askBeforePost ? ' checked' : '') + ' style="cursor:pointer"> ' + t('askBefore') + '</label></div>';

        const escapedTemplate = (s.guestbookTemplate || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
        html += '<div style="display:flex;align-items:center;gap:16px;margin-bottom:12px;position:relative">';
        html += '<div style="position:relative"><span id="zoe-cfg-guestbook-label" style="font-weight:bold;color:' + accent + ';cursor:pointer;display:flex;align-items:center;text-decoration:underline dotted;text-underline-offset:3px">' + t('message') + '</span>';
        html += '<div id="zoe-cfg-guestbook-tooltip" style="display:none;position:absolute;top:100%;left:0;margin-top:4px;z-index:2;background:#16213e;border:1px solid ' + accent + ';border-radius:6px;padding:8px 10px;font-size:11px;line-height:1.4;color:#ddd;width:240px;box-sizing:border-box;word-wrap:break-word;white-space:normal;box-shadow:0 2px 12px rgba(0,0,0,0.6)">' + t('guestbookTooltip') + '</div>';
        html += '<textarea id="zoe-cfg-guestbookTemplate" style="display:none">' + escapedTemplate + '</textarea></div>';
        const escapedChat = (s.chatTemplate || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
        html += '<div style="position:relative"><label id="zoe-cfg-chat-label" style="display:flex;align-items:center;gap:6px;color:' + accent + ';cursor:pointer;white-space:nowrap;font-weight:bold;text-decoration:underline dotted;text-underline-offset:3px">' + t('chat') + '<input type="checkbox" id="zoe-cfg-chatToManagers"' + (s.chatToManagers ? ' checked' : '') + ' style="cursor:pointer;width:16px;height:16px;flex-shrink:0"></label>';
        html += '<textarea id="zoe-cfg-chatTemplate" style="display:none">' + escapedChat + '</textarea>';
        html += '<div id="zoe-cfg-chat-tooltip" style="display:none;position:absolute;top:100%;left:0;margin-top:4px;z-index:2;background:#16213e;border:1px solid ' + accent + ';border-radius:6px;padding:8px 10px;font-size:11px;line-height:1.4;color:#ddd;width:240px;box-sizing:border-box;word-wrap:break-word;white-space:normal;box-shadow:0 2px 12px rgba(0,0,0,0.6)">' + t('chatTooltip') + '</div></div>';
        html += '</div>';
                const flagCn = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 12" width="16" height="12"><rect width="16" height="12" fill="#de2910"/><g fill="#ffde00"><polygon points="2,1 2.5,2.5 1,2 2.5,1.5"/><polygon points="5,0 5.3,1 4,0.6"/><polygon points="6,1.5 6.3,2.5 5,2.1"/><polygon points="6,3.5 6.3,4.5 5,4.1"/><polygon points="5,5 5.3,6 4,5.6"/></g></svg>';
        html += '<div id="zoe-cn-flag-row" style="position:relative;display:flex;align-items:center;gap:10px;margin-bottom:12px"><label id="zoe-cn-flag-label" style="display:flex;align-items:center;gap:6px;font-size:12px;color:#eee;cursor:pointer;white-space:nowrap"><input type="checkbox" id="zoe-cfg-autoChineseSwitch"' + (s.autoChineseSwitch ? ' checked' : '') + ' style="cursor:pointer"> ' + flagCn + ' <span style="color:#f44336;font-size:16px;font-weight:bold;line-height:1">✖</span></label><div style="display:flex;align-items:center;gap:4px"><span style="font-weight:bold;color:#ccc">' + t('sendMessageTo') + '</span><select id="zoe-cfg-boardType" style="padding:3px;border:1px solid #555;border-radius:4px;background:#16213e;color:#eee;font-size:11px;width:auto"><option value="none"' + (s.boardType === 'none' ? ' selected' : '') + '>' + t('none') + '</option><option value="open"' + (s.boardType === 'open' ? ' selected' : '') + '>' + t('open') + '</option><option value="federation"' + (s.boardType === 'federation' ? ' selected' : '') + '>' + t('federationMembers') + '</option><option value="team"' + (s.boardType === 'team' ? ' selected' : '') + '>' + t('firstTeamMembers') + '</option></select></div></div>';
        const showWarn = s.guestbookTemplate && s.guestbookTemplate.trim() && !/\*image\*/.test(s.guestbookTemplate) && !/\*image_stats\*/.test(s.guestbookTemplate);
        html += '<div id="zoe-cfg-no-image-warn" style="display:' + (showWarn ? 'block' : 'none') + ';margin-bottom:12px;padding:6px 8px;background:#3a1a1a;border:1px solid #f44336;border-radius:4px;color:#f44336;font-size:11px">' + t('noImageWarning') + '</div>';
        html += '</div>';

        html += '<div style="display:flex;flex-wrap:wrap;gap:12px;margin-bottom:12px">';
        html += '<div style="flex:1;min-width:100px"><div style="font-weight:bold;margin-bottom:6px;color:#ccc">' + t('tableWidth') + '</div>';
        html += '<select id="zoe-cfg-tableWidth" style="padding:4px;border:1px solid #555;border-radius:4px;background:#16213e;color:#eee;font-size:12px;width:auto">';
        [50, 60, 75, 90, 100].forEach(v => {
            const sel = s.tableWidth === v ? ' selected' : '';
            html += '<option value="' + v + '"' + sel + '>' + v + '%</option>';
        });
        html += '</select></div>';

        html += '<div style="flex:1;min-width:130px"><div style="font-weight:bold;margin-bottom:6px;color:#ccc">' + t('resolution') + '</div>';
        html += '<select id="zoe-cfg-imgSize" style="padding:4px;border:1px solid #555;border-radius:4px;background:#16213e;color:#eee;font-size:12px;width:auto">';
        [
            { value: 'small', label: t('small') },
            { value: 'normal', label: t('normal') },
            { value: 'large', label: t('large') },
            { value: 'xlarge', label: t('xlarge') },
            { value: 'xxlarge', label: t('xxlarge') }
        ].forEach(o => {
            const sel = s.imgSize === o.value ? ' selected' : '';
            html += '<option value="' + o.value + '"' + sel + '>' + o.label + '</option>';
        });
        html += '</select></div>';

        html += '<div style="min-width:70px"><div id="zoe-cfg-quality-label" style="font-weight:bold;margin-bottom:6px;color:#ccc;cursor:default">' + t('quality') + '</div>';
        html += '<select id="zoe-cfg-imgScale" style="padding:4px;border:1px solid #555;border-radius:4px;background:#16213e;color:#eee;font-size:12px;width:auto">';
        [1, 2, 3].forEach(v => {
            const sel = (s.imgScale || 1) === v ? ' selected' : '';
            html += '<option value="' + v + '"' + sel + '>' + v + 'x</option>';
        });
        html += '</select></div>';
        html += '</div>';

        html += '<div style="margin-bottom:12px"><div style="font-weight:bold;margin-bottom:6px;color:#ccc">' + t('deleteImageAfter') + '</div>';
        html += '<select id="zoe-cfg-imgExpiration" style="padding:4px;border:1px solid #555;border-radius:4px;background:#16213e;color:#eee;font-size:12px;width:auto">';
        [
            { value: 604800, label: t('after1Week') },
            { value: 1209600, label: t('after2Weeks') },
            { value: 1814400, label: t('after3Weeks') },
            { value: 2592000, label: t('after1Month') },
            { value: 5184000, label: t('after2Months') },
            { value: 7776000, label: t('after3Months') },
            { value: 15552000, label: t('after6Months') }
        ].forEach(o => {
            const selected = s.imgExpiration === o.value ? 'selected' : '';
            html += '<option value="' + o.value + '" ' + selected + '>' + o.label + '</option>';
        });
        html += '</select></div>';

        html += '<div style="display:flex;align-items:center;flex-wrap:nowrap;gap:6px;margin-bottom:12px;white-space:nowrap"><div style="position:relative"><span id="zoe-cfg-autoRun-label" style="font-weight:bold;color:#ccc">' + t('auto') + '</span><div id="zoe-cfg-autoRun-tooltip" style="display:none;position:absolute;top:100%;left:0;margin-top:4px;z-index:2;background:#16213e;border:1px solid ' + accent + ';border-radius:6px;padding:8px 10px;font-size:11px;line-height:1.4;color:#ddd;width:240px;box-sizing:border-box;word-wrap:break-word;white-space:normal;box-shadow:0 2px 12px rgba(0,0,0,0.6)">' + t('autoRunTooltip') + '</div></div>';
        html += '<input type="checkbox" id="zoe-cfg-autoRun"' + (s.autoRun ? ' checked' : '') + ' style="cursor:pointer;width:16px;height:16px;flex-shrink:0">';
        html += '<span style="font-size:11px;color:#888;margin-left:4px">' + t('run') + '</span> <input type="text" id="zoe-cfg-autoRunBefore" value="' + s.autoRunBefore + '" style="width:30px;padding:4px 4px;border:1px solid #555;border-radius:4px;background:#16213e;color:#eee;font-size:12px;text-align:center;outline:none">';
        html += ' <span style="font-size:11px;color:#888">' + t('hoursBeforeNextRound') + '</span>';
        html += '</div>';

        html += '<div style="display:flex;align-items:center;flex-wrap:nowrap;gap:6px;margin-bottom:12px;white-space:nowrap"><div style="position:relative"><span id="zoe-cfg-autoMsg-label" style="font-weight:bold;color:' + accent + ';cursor:pointer;text-decoration:underline dotted;text-underline-offset:3px">' + t('autoMessage') + '</span><div id="zoe-cfg-autoMsg-tooltip" style="display:none;position:absolute;bottom:100%;left:0;margin-bottom:4px;z-index:2;background:#16213e;border:1px solid ' + accent + ';border-radius:6px;padding:8px 10px;font-size:11px;line-height:1.4;color:#ddd;width:240px;box-sizing:border-box;word-wrap:break-word;white-space:normal;box-shadow:0 2px 12px rgba(0,0,0,0.6)">' + t('autoMessageTooltip') + '</div></div>';
        html += '<input type="checkbox" id="zoe-cfg-autoMessage"' + (s.autoMessage ? ' checked' : '') + ' style="cursor:pointer;width:16px;height:16px;flex-shrink:0">';
        html += '<span style="font-size:11px;color:#888;margin-left:4px">' + t('run') + '</span> <input type="text" id="zoe-cfg-autoMessageBefore" value="' + s.autoMessageBefore + '" style="width:30px;padding:4px 4px;border:1px solid #555;border-radius:4px;background:#16213e;color:#eee;font-size:12px;text-align:center;outline:none">';
        html += ' <span style="font-size:11px;color:#888">' + t('hoursBeforeNextRound') + '</span>';
        html += '<textarea id="zoe-cfg-autoMessageTemplate" style="display:none">' + (s.autoMessageTemplate || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;') + '</textarea>';
        html += '</div>';


        html += '<div style="display:flex;justify-content:flex-end;align-items:center;gap:12px"><a href="https://www.managerzone.com/?p=profile&uid=6921358&sport=soccer" target="_blank" id="zoe-cfg-sugestao-link" style="color:#f44336;font-size:12px;text-decoration:none;cursor:pointer;margin-right:auto">' + t('suggestions') + '</a><button id="zoe-cfg-version-history" style="background:#555;color:#fff;border:none;padding:6px 16px;border-radius:4px;cursor:pointer;font-size:12px">' + t('versionHistory') + '</button><button id="zoe-cfg-check-updates" style="background:#555;color:#fff;border:none;padding:6px 16px;border-radius:4px;cursor:pointer;font-size:12px">' + t('checkUpdates') + '</button><button id="zoe-clash-cfg-save" style="background:' + accent + ';color:#fff;border:none;padding:6px 16px;border-radius:4px;cursor:pointer;font-size:12px">' + t('save') + '</button></div>';

        panel.innerHTML = html;
        doc.body.appendChild(panel);

        // Event listener para dropdown customizado de idioma
        const langTrigger = document.getElementById('zoe-cfg-language');
        const langDropdown = document.getElementById('zoe-lang-dropdown');
        if (langTrigger && langDropdown) {
            langTrigger.onclick = (e) => {
                e.stopPropagation();
                langDropdown.style.display = langDropdown.style.display === 'block' ? 'none' : 'block';
            };

            document.addEventListener('mousedown', (e) => {
                if (!langTrigger.contains(e.target) && !langDropdown.contains(e.target)) {
                    langDropdown.style.display = 'none';
                }
            });

            const langOptions = langDropdown.querySelectorAll('.zoe-lang-option');
            langOptions.forEach(opt => {
                opt.onclick = (e) => {
                    e.stopPropagation();
                    const newLang = opt.dataset.lang;
                    if (setLanguage(newLang)) {
                        langDropdown.style.display = 'none';
                        panel.remove();
                        showClashSettings(sport);
                    }
                };
            });
        }

        const tipEl = doc.createElement('div');
        tipEl.style.cssText = 'position:fixed;z-index:99999999;padding:6px 10px;background:#16213e;color:#ddd;border:1px solid ' + accent + ';border-radius:6px;font-size:11px;pointer-events:none;display:none;white-space:nowrap;box-shadow:0 2px 12px rgba(0,0,0,0.6)';
        tipEl.textContent = t('chineseTooltip');
        doc.body.appendChild(tipEl);
        const flagLabel = panel.querySelector('#zoe-cn-flag-label');
        if (flagLabel) {
            flagLabel.onmouseenter = (e) => {
                tipEl.style.display = 'block';
                tipEl.textContent = t('chineseTooltip');
                const r = flagLabel.getBoundingClientRect();
                tipEl.style.left = r.left + 'px';
                tipEl.style.top = (r.bottom + 4) + 'px';
            };
            flagLabel.onmouseleave = () => { tipEl.style.display = 'none'; };
        }

        const sugLink = panel.querySelector('#zoe-cfg-sugestao-link');
        if (sugLink) {
            sugLink.onmouseenter = () => {
                tipEl.style.display = 'block';
                tipEl.textContent = t('sendSuggestions');
                const r = sugLink.getBoundingClientRect();
                tipEl.style.left = r.left + 'px';
                tipEl.style.top = (r.top - 30) + 'px';
            };
            sugLink.onmouseleave = () => { tipEl.style.display = 'none'; tipEl.textContent = t('chineseTooltip'); };
        }

        const qualityLabel = panel.querySelector('#zoe-cfg-quality-label');
        if (qualityLabel) {
            qualityLabel.onmouseenter = () => {
                tipEl.style.display = 'block';
                tipEl.textContent = t('imageQuality');
                const r = qualityLabel.getBoundingClientRect();
                tipEl.style.left = r.left + 'px';
                tipEl.style.top = (r.bottom + 4) + 'px';
            };
            qualityLabel.onmouseleave = () => { tipEl.style.display = 'none'; tipEl.textContent = t('chineseTooltip'); };
        }

        const askLabel = panel.querySelector('#zoe-cfg-ask-label');
        if (askLabel) {
            askLabel.onmouseenter = () => {
                tipEl.style.display = 'block';
                tipEl.textContent = t('askBeforeTooltip');
                const r = askLabel.getBoundingClientRect();
                tipEl.style.left = r.left + 'px';
                tipEl.style.top = (r.bottom + 4) + 'px';
            };
            askLabel.onmouseleave = () => { tipEl.style.display = 'none'; };
        }

        const span = doc.createElement('span');
        span.style.cssText = 'position:absolute;visibility:hidden;font:12px Arial,sans-serif;white-space:nowrap';
        doc.body.appendChild(span);
        panel.querySelectorAll('select:not(#zoe-cfg-language)').forEach(sel => {
            span.textContent = sel.parentElement.querySelector('div[style*="font-weight:bold"]')?.textContent || '';
            let maxW = span.offsetWidth;
            Array.from(sel.options).forEach(o => { span.textContent = o.text; if (span.offsetWidth > maxW) maxW = span.offsetWidth; });
            sel.style.width = (maxW + 28) + 'px';
        });
        span.remove();

        const colsTrigger = panel.querySelector('#zoe-cfg-cols-trigger');
        const colsDropdown = panel.querySelector('#zoe-cfg-cols-dropdown');
        const colsCbs = panel.querySelectorAll('.zoe-cfg-col-cb');
        function updateColsLabel() {
            const n = panel.querySelectorAll('.zoe-cfg-col-cb:checked').length;
            colsTrigger.textContent = n + ' de ' + colsCbs.length + ' ' + t('selectedCount');
        }
        updateColsLabel();
        colsTrigger.onclick = () => { colsDropdown.style.display = colsDropdown.style.display === 'none' ? 'block' : 'none'; };
        colsCbs.forEach(cb => { cb.onchange = () => updateColsLabel(); });
        doc.addEventListener('mousedown', (e) => {
            if (!panel.querySelector('#zoe-cfg-cols-wrap').contains(e.target)) colsDropdown.style.display = 'none';
        });

        const clashTypeEl = panel.querySelector('#zoe-cfg-clashType');
        const offerOptsEl = panel.querySelector('#zoe-cfg-offer-opts');
        if (clashTypeEl) clashTypeEl.onchange = () => {
            offerOptsEl.style.display = clashTypeEl.value === 'offer' ? 'block' : 'none';
        };

        const closeBtn = panel.querySelector('#zoe-clash-cfg-close');
        if (closeBtn) closeBtn.onclick = () => panel.remove();

        const arbInput = panel.querySelector('#zoe-cfg-autoRunBefore');
        function arbClamp(val) { return Math.min(Math.max(val, 0), 21); }
        function arbUpdate() {
            let v = parseInt(arbInput.value, 10);
            if (isNaN(v)) v = 0;
            arbInput.value = arbClamp(v);
        }
        if (arbInput) arbInput.onkeydown = (e) => {
            if (e.key === 'ArrowUp') { e.preventDefault(); const v = parseInt(arbInput.value, 10) || 0; arbInput.value = arbClamp(v + 1); }
            if (e.key === 'ArrowDown') { e.preventDefault(); const v = parseInt(arbInput.value, 10) || 0; arbInput.value = arbClamp(v - 1); }
        };
        if (arbInput) arbInput.oninput = () => {
            const v = parseInt(arbInput.value, 10);
            if (!isNaN(v)) arbInput.value = arbClamp(v);
        };
        if (arbInput) arbInput.onblur = arbUpdate;

        const ambInput = panel.querySelector('#zoe-cfg-autoMessageBefore');
        function ambClamp(val) { return Math.min(Math.max(val, 12), 48); }
        function ambUpdate() {
            let v = parseInt(ambInput.value, 10);
            if (isNaN(v)) v = 24;
            ambInput.value = ambClamp(v);
        }
        if (ambInput) ambInput.onkeydown = (e) => {
            if (e.key === 'ArrowUp') { e.preventDefault(); const v = parseInt(ambInput.value, 10) || 24; ambInput.value = ambClamp(v + 1); }
            if (e.key === 'ArrowDown') { e.preventDefault(); const v = parseInt(ambInput.value, 10) || 24; ambInput.value = ambClamp(v - 1); }
        };
        if (ambInput) ambInput.oninput = () => {
            const v = parseInt(ambInput.value, 10);
            if (!isNaN(v)) ambInput.value = ambClamp(v);
        };
        if (ambInput) ambInput.onblur = ambUpdate;

        const chatLabel = panel.querySelector('#zoe-cfg-chat-label');
        const chatTooltip = panel.querySelector('#zoe-cfg-chat-tooltip');
        if (chatLabel && chatTooltip) {
            chatLabel.onmouseenter = () => { chatTooltip.style.display = 'block'; };
            chatLabel.onmouseleave = () => { chatTooltip.style.display = 'none'; };
            chatTooltip.onmouseenter = () => { chatTooltip.style.display = 'block'; };
            chatTooltip.onmouseleave = () => { chatTooltip.style.display = 'none'; };
        }
        // Tooltips para as outras labels (igual ao chat)
        const guestbookLabel = panel.querySelector('#zoe-cfg-guestbook-label');
        const guestbookTooltip = panel.querySelector('#zoe-cfg-guestbook-tooltip');
        if (guestbookLabel && guestbookTooltip) {
            guestbookLabel.onmouseenter = () => { guestbookTooltip.style.display = 'block'; };
            guestbookLabel.onmouseleave = () => { guestbookTooltip.style.display = 'none'; };
            guestbookTooltip.onmouseenter = () => { guestbookTooltip.style.display = 'block'; };
            guestbookTooltip.onmouseleave = () => { guestbookTooltip.style.display = 'none'; };
        }
        const autoRunLabel = panel.querySelector('#zoe-cfg-autoRun-label');
        const autoRunTooltip = panel.querySelector('#zoe-cfg-autoRun-tooltip');
        if (autoRunLabel && autoRunTooltip) {
            autoRunLabel.onmouseenter = () => { autoRunTooltip.style.display = 'block'; };
            autoRunLabel.onmouseleave = () => { autoRunTooltip.style.display = 'none'; };
            autoRunTooltip.onmouseenter = () => { autoRunTooltip.style.display = 'block'; };
            autoRunTooltip.onmouseleave = () => { autoRunTooltip.style.display = 'none'; };
        }
        const autoMsgLabel = panel.querySelector('#zoe-cfg-autoMsg-label');
        const autoMsgTooltip = panel.querySelector('#zoe-cfg-autoMsg-tooltip');
        if (autoMsgLabel && autoMsgTooltip) {
            autoMsgLabel.onmouseenter = () => { autoMsgTooltip.style.display = 'block'; };
            autoMsgLabel.onmouseleave = () => { autoMsgTooltip.style.display = 'none'; };
            autoMsgTooltip.onmouseenter = () => { autoMsgTooltip.style.display = 'block'; };
            autoMsgTooltip.onmouseleave = () => { autoMsgTooltip.style.display = 'none'; };
        }
        if (chatLabel) chatLabel.onclick = (e) => {
            const cb = panel.querySelector('#zoe-cfg-chatToManagers');
            if (e.target === cb) return;
            e.preventDefault();
            const modal = doc.createElement('div');
            modal.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);z-index:10000000;background:#1a1a2e;border:2px solid ' + accent + ';border-radius:10px;padding:16px 10px;font-family:Arial,sans-serif;color:#eee;font-size:13px;width:85%;max-width:460px;box-shadow:0 4px 24px rgba(0,0,0,0.7)';
            const chatS = getClashSettings(sport);
            const chatEsc = (chatS.chatTemplate || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
            modal.innerHTML = '<div style="display:flex;align-items:center;margin-bottom:12px;position:relative"><b style="font-size:14px;color:' + accent + ';width:100%;text-align:center">' + t('chatModalTitle') + '</b><span id="zoe-cfg-chat-close" style="cursor:pointer;font-size:16px;color:#999;position:absolute;right:0;top:0">&times;</span></div>';
            modal.innerHTML += '<textarea id="zoe-cfg-chat-template" style="width:100%;padding:6px;border:1px solid #555;border-radius:4px;background:#16213e;color:#eee;font-size:12px;box-sizing:border-box;resize:vertical;overflow:hidden">' + chatEsc + '</textarea>';
            modal.innerHTML += '<div style="font-size:11px;color:#888;margin-top:4px;line-height:1.5"><br>' + t('chatModalVariables') + ' <b>*user*</b>, <b>*team*</b>, <b>*elo*</b>, <b>*LMV*</b> ' + t('chatModalOurFed') + ' e <b>*user_rival*</b>, <b>*team_rival*</b>, <b>*elo_rival*</b>, <b>*LMV_rival*</b> ' + t('chatModalRivalFed') + ', <b>*elo_dif*</b>, <b>*LMV_dif*</b> ' + t('chatModalDifBetween') + '<br>' + t('chatModalRoundEquals') + ', ' + t('chatModalSeasonEquals') + ', ' + t('chatModalDivisionEquals') + '.</div>';
            modal.innerHTML += '<div style="margin-top:8px"><div style="position:relative;display:inline-block"><button id="zoe-chat-example-btn" style="background:#2a2f3a;color:#fff;border:1px solid #555;border-radius:4px;padding:4px 12px;cursor:pointer;font-size:11px;font-family:Arial,sans-serif">' + t('chatModalExample') + '</button><div id="zoe-chat-example-tooltip" style="display:none;position:absolute;bottom:100%;left:0;margin-bottom:4px;z-index:100;background:#16213e;border:1px solid #555;border-radius:6px;padding:8px 10px;font-size:11px;line-height:1.4;color:#ddd;width:325px;box-shadow:0 2px 12px rgba(0,0,0,0.6)">' + t('chatModalUserHere') + '<br>' + t('chatModalUserTeam') + '<br>' + t('chatModalUserRivalTeam') + '<br>' + t('chatModalSummary') + '<br><br>' + t('chatModalOutput') + ':<br>' + t('chatModalExampleOutput') + '<br>' + t('chatModalExampleOutput2') + '<br>' + t('chatModalExampleOutput3') + '<br>' + t('chatModalExampleOutput4') + '</div></div></div>';
            modal.innerHTML += '<div style="font-size:11px;color:#888;margin-top:8px">' + t('chatModalLimit') + '</div>';
            modal.innerHTML += '<div style="display:flex;justify-content:flex-end;align-items:center;gap:12px;margin-top:12px"><button id="zoe-cfg-chat-test" style="background:#ff9800;color:#fff;border:none;padding:6px 16px;border-radius:4px;cursor:pointer;font-size:12px">' + t('chatModalTest') + '</button><button id="zoe-cfg-chat-save" style="background:' + accent + ';color:#fff;border:none;padding:6px 16px;border-radius:4px;cursor:pointer;font-size:12px">' + t('templateModalSave') + '</button></div>';
            modal.querySelector('#zoe-chat-example-btn').onmouseenter = () => { modal.querySelector('#zoe-chat-example-tooltip').style.display = 'block'; };
            modal.querySelector('#zoe-chat-example-btn').onmouseleave = () => { modal.querySelector('#zoe-chat-example-tooltip').style.display = 'none'; };
            doc.body.appendChild(modal);
            const chatTa = modal.querySelector('#zoe-cfg-chat-template');
            function chatAutoSize() { chatTa.style.height = 'auto'; chatTa.style.height = chatTa.scrollHeight + 'px'; }
            chatAutoSize();
            chatTa.oninput = chatAutoSize;
            modal.querySelector('#zoe-cfg-chat-close').onclick = () => modal.remove();
            const chatTestBtn = modal.querySelector('#zoe-cfg-chat-test');
            if (chatTestBtn) chatTestBtn.onclick = () => {
                const template = modal.querySelector('#zoe-cfg-chat-template').value;
                panel.querySelector('#zoe-cfg-chatTemplate').value = template;
                const cur = getClashConfig(sport) || {};
                saveClashConfig(sport, Object.assign({}, cur, { chatTemplate: template }));
                testChatMessages(sport).catch(function(e) { console.log('ZOE Chat: erro no teste:', e); });
            };
            modal.querySelector('#zoe-cfg-chat-save').onclick = () => {
                const template = modal.querySelector('#zoe-cfg-chat-template').value;
                panel.querySelector('#zoe-cfg-chatTemplate').value = template;
                const cur = getClashConfig(sport) || {};
                const newCfg = Object.assign({}, cur, { chatTemplate: template });
                saveClashConfig(sport, newCfg);
                console.log('ZOE Clash: chat guardado (' + sport + '):', JSON.stringify(template));
                modal.remove();
            };
        };

        const gbLabel = panel.querySelector('#zoe-cfg-guestbook-label');
        if (gbLabel) gbLabel.onclick = () => {
            const modal = doc.createElement('div');
            modal.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);z-index:10000000;background:#1a1a2e;border:2px solid ' + accent + ';border-radius:10px;padding:16px 10px;font-family:Arial,sans-serif;color:#eee;font-size:13px;width:85%;max-width:460px;box-shadow:0 4px 24px rgba(0,0,0,0.7)';
            const gbS = getClashSettings(sport);
            const gbEsc = (gbS.guestbookTemplate || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
            modal.innerHTML = '<div style="display:flex;align-items:center;margin-bottom:12px;position:relative"><b style="font-size:14px;color:' + accent + ';width:100%;text-align:center">' + t('templateModalTitle') + '</b><span id="zoe-cfg-gb-close" style="cursor:pointer;font-size:16px;color:#999;position:absolute;right:0;top:0">&times;</span></div>';
            modal.innerHTML += '<textarea id="zoe-cfg-gb-template" style="width:100%;padding:6px;border:1px solid #555;border-radius:4px;background:#16213e;color:#eee;font-size:12px;box-sizing:border-box;resize:vertical;overflow:hidden">' + gbEsc + '</textarea>';
            modal.innerHTML += '<div style="font-size:11px;color:#888;margin-top:4px">' + t('availableVariables') + ' <b>*round*</b>=' + t('varDescRound') + ', <b>*season*</b>=' + t('varDescSeason') + ', <b>*division*</b>=' + t('varDescDivision') + ', <b>*rival*</b>=' + t('varDescRival') + ', <b>*image*</b>=' + t('varDescImage') + ', <b>*image_stats*</b>=' + t('varDescImageStats') +', <b>*url*</b>=' + t('varDescUrl') + '</div>';
            // Opção "Confirmar Mensagem": pede confirmação com o texto editável
            // antes de publicar no painel. Hover na etiqueta mostra a descrição.
            // Numa só string: com `innerHTML +=` o contentor flex era fechado
            // logo no primeiro fragmento e a etiqueta caía para a linha de
            // baixo do checkbox.
            modal.innerHTML += '<div style="display:flex;align-items:center;gap:8px;margin-top:10px">'
                + '<input type="checkbox" id="zoe-cfg-gb-confirm"' + (gbS.guestbookConfirm ? ' checked' : '') + ' style="cursor:pointer;width:16px;height:16px;flex-shrink:0;margin:0">'
                + '<span style="position:relative;display:inline-block">'
                + '<span id="zoe-cfg-gb-confirm-label" style="font-weight:bold;color:#ccc;cursor:help;text-decoration:underline dotted;text-underline-offset:3px">' + t('confirmMessageLabel') + '</span>'
                + '<span id="zoe-cfg-gb-confirm-tooltip" style="display:none;position:absolute;bottom:100%;left:0;margin-bottom:4px;z-index:100;background:#16213e;border:1px solid ' + accent + ';border-radius:6px;padding:8px 10px;font-size:11px;line-height:1.4;color:#ddd;width:240px;box-sizing:border-box;white-space:normal;box-shadow:0 2px 12px rgba(0,0,0,0.6)">' + t('confirmMessageTooltip') + '</span>'
                + '</span>'
                + '</div>';
            modal.innerHTML += '<div style="display:flex;justify-content:flex-end;align-items:center;gap:12px;margin-top:12px"><button id="zoe-cfg-gb-test" style="background:#ff9800;color:#fff;border:none;padding:6px 16px;border-radius:4px;cursor:pointer;font-size:12px">Pré-Vizualização</button><button id="zoe-cfg-gb-save" style="background:' + accent + ';color:#fff;border:none;padding:6px 16px;border-radius:4px;cursor:pointer;font-size:12px">' + t('templateModalSave') + '</button></div>';
            doc.body.appendChild(modal);
            const gbTa = modal.querySelector('#zoe-cfg-gb-template');
            function gbAutoSize() { gbTa.style.height = 'auto'; gbTa.style.height = gbTa.scrollHeight + 'px'; }
            gbAutoSize();
            gbTa.oninput = gbAutoSize;
            const gbConfirmLabel = modal.querySelector('#zoe-cfg-gb-confirm-label');
            const gbConfirmTip = modal.querySelector('#zoe-cfg-gb-confirm-tooltip');
            if (gbConfirmLabel && gbConfirmTip) {
                gbConfirmLabel.onmouseenter = () => { gbConfirmTip.style.display = 'block'; };
                gbConfirmLabel.onmouseleave = () => { gbConfirmTip.style.display = 'none'; };
                gbConfirmTip.onmouseenter = () => { gbConfirmTip.style.display = 'block'; };
                gbConfirmTip.onmouseleave = () => { gbConfirmTip.style.display = 'none'; };
            }
            // Grava logo que se liga/desliga (independente do botão Guardar).
            const gbConfirmCb = modal.querySelector('#zoe-cfg-gb-confirm');
            if (gbConfirmCb) gbConfirmCb.onchange = () => {
                const curCfgConfirm = getClashConfig(sport) || {};
                saveClashConfig(sport, Object.assign({}, curCfgConfirm, { guestbookConfirm: gbConfirmCb.checked }));
                console.log('ZOE Clash: Confirmar Mensagem =', gbConfirmCb.checked, '(' + sport + ')');
            };
            modal.querySelector('#zoe-cfg-gb-close').onclick = () => modal.remove();
            modal.querySelector('#zoe-cfg-gb-test').onclick = () => {
                const template = modal.querySelector('#zoe-cfg-gb-template').value;
                panel.querySelector('#zoe-cfg-guestbookTemplate').value = template;
                const cur = getClashConfig(sport) || {};
                saveClashConfig(sport, Object.assign({}, cur, { guestbookTemplate: template }));
                testClashScreenshot(sport, Object.assign({}, getClashSettings(sport), { guestbookTemplate: template }));
            };
            modal.querySelector('#zoe-cfg-gb-save').onclick = () => {
                const template = modal.querySelector('#zoe-cfg-gb-template').value;
                panel.querySelector('#zoe-cfg-guestbookTemplate').value = template;
                const cur = getClashConfig(sport) || {};
                const confirmCb = modal.querySelector('#zoe-cfg-gb-confirm');
                const newCfg = Object.assign({}, cur, { guestbookTemplate: template, guestbookConfirm: !!(confirmCb && confirmCb.checked) });
                saveClashConfig(sport, newCfg);
                console.log('ZOE Clash: mensagem guardada (' + sport + '):', JSON.stringify(template));
                const warnEl = panel.querySelector('#zoe-cfg-no-image-warn');
                const showWarn2 = template && template.trim() && !/\*image\*/.test(template) && !/\*image_stats\*/.test(template);
                if (warnEl) warnEl.style.display = showWarn2 ? 'block' : 'none';
                updateClashGearColor(sport, newCfg);
                modal.remove();
            };
        };

        const ambLabel = panel.querySelector('#zoe-cfg-autoMsg-label');
        if (ambLabel) ambLabel.onclick = () => {
            const modal = doc.createElement('div');
            modal.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);z-index:10000000;background:#1a1a2e;border:2px solid ' + accent + ';border-radius:10px;padding:16px 10px;font-family:Arial,sans-serif;color:#eee;font-size:13px;width:85%;max-width:460px;box-shadow:0 4px 24px rgba(0,0,0,0.7)';
            const curS = getClashSettings(sport);
            const escTemplate = (curS.autoMessageTemplate || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
            modal.innerHTML = '<div style="display:flex;align-items:center;margin-bottom:12px;position:relative"><b style="font-size:14px;color:' + accent + ';width:100%;text-align:center">' + t('autoMessage') + '</b><span id="zoe-cfg-amsg-close" style="cursor:pointer;font-size:16px;color:#999;position:absolute;right:0;top:0">&times;</span></div>';
            modal.innerHTML += '<textarea id="zoe-cfg-autoMessageTemplate" style="width:100%;padding:6px;border:1px solid #555;border-radius:4px;background:#16213e;color:#eee;font-size:12px;box-sizing:border-box;resize:vertical;overflow:hidden">' + escTemplate + '</textarea>';
            modal.innerHTML += '<div style="display:flex;justify-content:flex-end;align-items:center;gap:12px;margin-top:12px"><button id="zoe-cfg-amsg-save" style="background:' + accent + ';color:#fff;border:none;padding:6px 16px;border-radius:4px;cursor:pointer;font-size:12px">' + t('templateModalSave') + '</button></div>';
            doc.body.appendChild(modal);
            const ambTa = modal.querySelector('#zoe-cfg-autoMessageTemplate');
            function ambAutoSize() { ambTa.style.height = 'auto'; ambTa.style.height = ambTa.scrollHeight + 'px'; }
            ambAutoSize();
            ambTa.oninput = ambAutoSize;
            modal.querySelector('#zoe-cfg-amsg-close').onclick = () => modal.remove();
            modal.querySelector('#zoe-cfg-amsg-save').onclick = () => {
                const template = modal.querySelector('#zoe-cfg-autoMessageTemplate').value;
                panel.querySelector('#zoe-cfg-autoMessageTemplate').value = template;
                const cur = getClashConfig(sport) || {};
                const newCfg = Object.assign({}, cur, { autoMessageTemplate: template });
                saveClashConfig(sport, newCfg);
                console.log('ZOE AutoMsg: template guardado (' + sport + '):', JSON.stringify(template));
                scheduleAutoMessage(sport).catch(function(e) { console.log('ZOE AutoMsg: erro ao agendar:', e); });
                modal.remove();
            };
        };

        const labelMap = [
            { labelId: 'zoe-cfg-guestbook-label', templateId: 'zoe-cfg-guestbookTemplate' },
            { labelId: 'zoe-cfg-chat-label', templateId: 'zoe-cfg-chatTemplate' },
            { labelId: 'zoe-cfg-autoMsg-label', templateId: 'zoe-cfg-autoMessageTemplate' }
        ];
        function updateConfigLabelColors() {
            const accent = getSportAccent(sport);
            labelMap.forEach(({ labelId, templateId }) => {
                const label = panel.querySelector('#' + labelId);
                const textarea = panel.querySelector('#' + templateId);
                if (label && textarea) {
                    const hasContent = textarea.value && textarea.value.trim().length > 0;
                    label.style.color = hasContent ? accent : '#f44336';
                }
            });
        }
        updateConfigLabelColors();
        labelMap.forEach(({ templateId }) => {
            const textarea = panel.querySelector('#' + templateId);
            if (textarea) textarea.addEventListener('input', updateConfigLabelColors);
        });

        const saveBtn = panel.querySelector('#zoe-clash-cfg-save');
        saveBtn.onclick = () => {
            const selectedCols = Array.from(panel.querySelectorAll('.zoe-cfg-col-cb:checked')).map(cb => cb.value);
            const newCfg = {
                clashType: clashTypeEl ? clashTypeEl.value : 'elo',
                teamsOffered: parseInt(panel.querySelector('#zoe-cfg-teamsOffered').value) || 1,
                showUsers: panel.querySelector('#zoe-cfg-showUsers').value === 'true',
                tableWidth: parseInt(panel.querySelector('#zoe-cfg-tableWidth').value) || 75,
                imgSize: panel.querySelector('#zoe-cfg-imgSize').value || 'normal',
                imgScale: parseInt(panel.querySelector('#zoe-cfg-imgScale').value) || 1,
                showTeams: selectedCols.includes('showTeams'),
                showElo: selectedCols.includes('showElo'),
                showLmv: selectedCols.includes('showLmv'),
                showStats: selectedCols.includes('showStats'),
                guestbookTemplate: panel.querySelector('#zoe-cfg-guestbookTemplate').value,
                imgExpiration: parseInt(panel.querySelector('#zoe-cfg-imgExpiration').value) || 604800,
                askBeforePost: panel.querySelector('#zoe-cfg-askBeforePost').checked,
                // lido da configuração viva: pode ter sido alterado na modal
                // "Editar Publicação no Painel" depois de abrir este painel.
                guestbookConfirm: getClashSettings(sport).guestbookConfirm,
                autoChineseSwitch: panel.querySelector('#zoe-cfg-autoChineseSwitch').checked,
                boardType: panel.querySelector('#zoe-cfg-boardType').value,
                autoRun: panel.querySelector('#zoe-cfg-autoRun').checked,
                autoRunBefore: Math.min(Math.max(parseInt(panel.querySelector('#zoe-cfg-autoRunBefore').value, 10) || 0, 0), 21),
                autoMessage: panel.querySelector('#zoe-cfg-autoMessage').checked,
                autoMessageBefore: Math.min(Math.max(parseInt(panel.querySelector('#zoe-cfg-autoMessageBefore').value, 10) || 24, 12), 48),
                autoMessageTemplate: panel.querySelector('#zoe-cfg-autoMessageTemplate').value,
                chatToManagers: panel.querySelector('#zoe-cfg-chatToManagers').checked,
                chatTemplate: panel.querySelector('#zoe-cfg-chatTemplate').value
                };
            saveClashConfig(sport, newCfg);
            console.log('ZOE Clash config guardada (' + sport + '):', JSON.stringify(newCfg));
            const warnEl = panel.querySelector('#zoe-cfg-no-image-warn');
            if (newCfg.guestbookTemplate && newCfg.guestbookTemplate.trim() && !templateHasImageVariable(newCfg.guestbookTemplate)) {
                if (warnEl) warnEl.style.display = 'block';
            } else {
                if (warnEl) warnEl.style.display = 'none';
            }
            updateClashGearColor(sport, newCfg);
            scheduleAutoRun(sport).catch(function(e) { console.log('ZOE AutoRun: erro ao agendar:', e); });
            scheduleAutoMessage(sport).catch(function(e) { console.log('ZOE AutoMsg: erro ao agendar:', e); });
            panel.remove();
        };

        const checkUpdatesBtn = panel.querySelector('#zoe-cfg-check-updates');
        if (checkUpdatesBtn) {
            checkUpdatesBtn.onclick = () => {
                checkUpdatesBtn.disabled = true;
                checkUpdatesBtn.textContent = '...';
                checkForUpdates(true).then(() => {
                    checkUpdatesBtn.disabled = false;
                    checkUpdatesBtn.textContent = t('checkUpdates');
                }).catch(() => {
                    checkUpdatesBtn.disabled = false;
                    checkUpdatesBtn.textContent = t('checkUpdates');
                });
            };
        }

        const versionHistoryBtn = panel.querySelector('#zoe-cfg-version-history');
        if (versionHistoryBtn) {
            versionHistoryBtn.onclick = () => { showVersionHistory(); };
        }
    }

    // --- AutoRun ---

    // Função para limpar o cache do calendário (útil para debugging)
    window.clearZoeScheduleCache = function(sport) {
        const cacheKey = 'zoe_schedule_' + (sport || 'hockey');
        GM_setValue(cacheKey, 'null');
        console.log('ZOE: cache do calendário limpo para', cacheKey);
    };

    // Função para limpar o estado de skipRound (forçar reprocessamento de uma jornada)
    window.clearZoeSkipRound = function(sport) {
        const skipKey = 'zoe_skip_round_' + (sport || 'hockey');
        GM_setValue(skipKey, 'null');
        console.log('ZOE: skipRound limpo para', skipKey);
    };

    // Expor GM_setValue globalmente para debugging via console
    window.zoeSetCache = function(key, value) {
        GM_setValue(key, value);
        console.log('ZOE: cache definido', key, '=', value);
    };

    // Escolhe a jornada alvo: a que ainda está dentro da janela (24h após o início da jornada)
    // mesmo que já tenha começado; senão, a próxima jornada futura.
    function findTargetRound(rounds, now) {
        if (!rounds || rounds.length === 0) return null;
        const sorted = rounds.slice().sort((a, b) => a.ts - b.ts);
        console.log('ZOE AutoRun: data atual:', new Date(now).toLocaleString());

        for (let i = 0; i < sorted.length; i++) {
            // Janela: 24 horas após o início da jornada
            const roundDate = new Date(sorted[i].ts);
            const start = new Date(sorted[i].ts);
            start.setHours(0, 0, 0, 0); // Início do dia da jornada
            const end = new Date(sorted[i].ts);
            end.setHours(roundDate.getHours() + 24, roundDate.getMinutes(), 0, 0); // 24h após o início

            console.log('ZOE AutoRun: jornada #' + sorted[i].round + ' janela: ' + start.toLocaleString() + ' a ' + end.toLocaleString());

            if (now >= start.getTime() && now <= end.getTime()) {
                console.log('ZOE AutoRun: jornada #' + sorted[i].round + ' está na janela, selecionada');
                return sorted[i];
            }
        }
        // Se nenhuma jornada estiver na janela, retornar a próxima jornada futura
        console.log('ZOE AutoRun: nenhuma jornada na janela, a buscar próxima jornada futura');
        for (let i = 0; i < sorted.length; i++) {
            if (sorted[i].ts > now) {
                console.log('ZOE AutoRun: próxima jornada futura: #' + sorted[i].round);
                return sorted[i];
            }
        }
        return sorted[sorted.length - 1];
    }

    async function fetchNextRoundData(sport) {
        const cacheKey = 'zoe_schedule_' + sport;
        let cached = null;
        try { cached = JSON.parse(GM_getValue(cacheKey, 'null')); } catch(e) { cached = null; }

        // O calendário é reutilizado durante alguns minutos dentro da mesma execução,
        // para não pedir os mesmos dados três vezes (decisão, fluxo e reagendamento).
        // Só se servem entradas completas (com rivalId, cid e rivalName): uma extração
        // falhada tem de voltar a ser tentada, para não fixar a falha em cache.
        const CACHE_TTL_MS = 5 * 60 * 1000;
        if (cached && cached.allRounds && cached.allRounds.length > 0) {
            const cacheAge = cached._timestamp ? (Date.now() - cached._timestamp) : Infinity;
            const cacheIncomplete = !cached.rivalId || !cached.cid || !cached.rivalName;
            if (!cached._timestamp || cacheAge > CACHE_TTL_MS || cacheIncomplete) {
                const cacheWhy = cacheAge === Infinity ? 'sem timestamp'
                    : (cacheIncomplete ? 'incompleto (sem rivalId/cid)'
                    : Math.floor(cacheAge/60000) + ' min');
                console.log('ZOE AutoRun: cache ' + cacheWhy + ', a refrescar');
                GM_setValue(cacheKey, 'null'); // Limpar o cache antigo
                cached = null;
            } else {
                const target = findTargetRound(cached.allRounds, Date.now());
                if (target && target.round === cached.round) {
                    console.log('ZOE AutoRun: calendário em cache, usar');
                    return cached;
                } else {
                    console.log('ZOE AutoRun: cache com round incorreto, a refrescar');
                    GM_setValue(cacheKey, 'null'); // Limpar o cache com round incorreto
                    cached = null;
                }
            }
        }

        let ourFedId = getOurFedId() || '';
        if (!ourFedId) {
            try {
                const discoveryHtml = await new Promise((resolve, reject) => {
                    GM_xmlhttpRequest({
                        method: 'GET', url: 'https://www.managerzone.com/?p=federations&changesport=' + sport + '&_nocache=' + Date.now(),
                        onload: (r) => resolve(r.responseText),
                        onerror: () => reject(), ontimeout: () => reject()
                    });
                });
                const logoMatch = discoveryHtml.match(/pic\.php\?type=federation(?:&amp;|&)fid=(\d+)/i);
                if (logoMatch) { saveOurFedId(logoMatch[1]); ourFedId = logoMatch[1]; }
            } catch(e) {}
            if (!ourFedId) { console.log('ZOE AutoRun: sem fed ID'); return null; }
        }
        const pageUrl = 'https://www.managerzone.com/?p=federations&sub=league&changesport=' + sport + '&fid=' + ourFedId + '&_nocache=' + Date.now();
        console.log('ZOE AutoRun: a buscar página league:', pageUrl);
        try {
            // A página league pode voltar transitória e sem o link do calendário
            // (ex.: página de logout devolvida quando há muitas abas a carregar
            // ao mesmo tempo). Repetir evita ficar com scheduleData = null e,
            // mais tarde, publicar "Jornada ?".
            let html = '';
            for (let attempt = 1; attempt <= 3; attempt++) {
                const attemptUrl = pageUrl + (attempt > 1 ? '&_retry=' + Date.now() : '');
                try {
                    html = await new Promise((resolve, reject) => {
                        GM_xmlhttpRequest({
                            method: 'GET', url: attemptUrl,
                            timeout: 20000,
                            onload: (r) => resolve(r.responseText || ''),
                            onerror: () => reject('Erro'), ontimeout: () => reject('Timeout')
                        });
                    });
                } catch(e) { html = ''; }
                const hasScheduleLink = /ajax\.php\?p=federations&sub=schedule[^"']+/.test(html || '');
                if (hasScheduleLink) break;
                console.log('ZOE AutoRun: página league sem link de calendário (tentativa ' + attempt + '/3)' + (attempt < 3 ? ' — a repetir' : ''));
                if (attempt < 3) await new Promise(r => setTimeout(r, 1500));
            }
            if (!html) { console.log('ZOE AutoRun: página league indisponível'); return null; }
            let season = '';
            let division = '';

            // Guardar o nome da nossa federação para os logs de AutoRun.
            const fedNameFromHtml = extractFedNameFromHtml(html, ourFedId);
            if (fedNameFromHtml) {
                saveCachedFedName(sport, fedNameFromHtml);
                console.log('ZOE AutoRun: nome da federação detetado =', fedNameFromHtml);
            } else {
                console.log('ZOE AutoRun: nome da federação não encontrado no HTML do calendário (cache =', getCachedFedName(sport) || 'vazio', ')');
            }

            const ajaxUrlMatches = (html.match(/ajax\.php\?p=federations&sub=schedule[^"']+/g) || [])
                .map(u => u.replace(/&amp;/g, '&'));
            const ajaxUrlWithDiv = ajaxUrlMatches.find(u => /[?&]level=\d+/.test(u) && /[?&]div=\d+/.test(u));
            const scrapedUrl = ajaxUrlWithDiv || ajaxUrlMatches[0];
            if (!scrapedUrl) { console.log('ZOE AutoRun: URL schedule AJAX não encontrada'); return null; }
            let scheduleAjaxUrl = 'https://www.managerzone.com/' + scrapedUrl;
            console.log('ZOE AutoRun: AJAX schedule URL:', scheduleAjaxUrl);

            const fetchScheduleAjax = (url) => new Promise((resolve) => {
                GM_xmlhttpRequest({
                    method: 'GET', url,
                    onload: (r) => resolve(r.responseText || ''),
                    onerror: () => resolve(''), ontimeout: () => resolve('')
                });
            });

            let ajaxHtml = await fetchScheduleAjax(scheduleAjaxUrl);
            console.log('ZOE AutoRun: AJAX resposta length:', ajaxHtml.length);

            // O calendário também contém links fed_link com o nome da nossa
            // federação; usar como segunda fonte de cache.
            const fedNameFromAjax = extractFedNameFromHtml(ajaxHtml, ourFedId);
            if (fedNameFromAjax) saveCachedFedName(sport, fedNameFromAjax);

            const seasonMatch = ajaxHtml.match(/data-season='(\d+)'[^>]*data-sub-season='(\d+)'/);
            if (seasonMatch) season = seasonMatch[1] + '.' + seasonMatch[2];
            if (!season) {
                const pageSeasonMatch = html.match(/[ÉE]poca\s+([\d.]+)/i);
                if (pageSeasonMatch) season = pageSeasonMatch[1];
            }
            console.log('ZOE AutoRun: [DEBUG] a procurar divisão no HTML da federação');
            const pageDivMatch = html.match(/title=["'][^"']*ivis[^"']*\s+([\d.]+)["']/i);
            if (pageDivMatch) {
                division = pageDivMatch[1];
                console.log('ZOE AutoRun: divisão extraída do título da página (após ivis):', division);
            }
            // Also try: number BEFORE "ivis" (e.g., "1.1º Divisão")
            if (!division) {
                const titleDivMatch = html.match(/title=["']([^"']*[\d.]+[ªº°]?[^"']*ivis[^"']*)["']/i);
                if (titleDivMatch) {
                    const numMatch = titleDivMatch[1].match(/([\d.]+)/);
                    if (numMatch) { division = numMatch[1]; console.log('ZOE AutoRun: divisão extraída do título da página (antes de ivis):', division); }
                }
            }
            // FIX: If no number found in title, extract the full title text
            if (!division) {
                const fullTitleMatch = html.match(/title=["']([^"']*ivis[^"']*)["']/i);
                if (fullTitleMatch) {
                    division = fullTitleMatch[1].trim();
                    console.log('ZOE AutoRun: divisão extraída do título da página (nome completo):', division);
                }
            }
            if (!division) {
                console.log('ZOE AutoRun: title="Division" não encontrado no HTML da federação, tentando DOM atual');
                const domDivLink = document.querySelector('.top-pane__season a[title*="ivis"]');
                if (domDivLink) {
                    const domDivTitle = domDivLink.getAttribute('title') || domDivLink.textContent || '';
                    console.log('ZOE AutoRun: [DEBUG] DOM divLink title =', JSON.stringify(domDivTitle));
                    const domDivMatch = domDivTitle.match(/([\d.]+)\s*$/);
                    if (domDivMatch) { division = domDivMatch[1]; console.log('ZOE AutoRun: divisão extraída do DOM atual (fim):', division); }
                    if (!division) {
                        const domDivMatchPre = domDivTitle.match(/([\d.]+)/);
                        if (domDivMatchPre) { division = domDivMatchPre[1]; console.log('ZOE AutoRun: divisão extraída do DOM atual (início):', division); }
                    }
                    // FIX: If no number found, use full title text (e.g., "Elite Division")
                    if (!division) { division = domDivTitle.trim(); console.log('ZOE AutoRun: divisão extraída do DOM atual (nome completo):', division); }
                }
            }
            if (!division) {
                const divMatch = scheduleAjaxUrl.match(/level=(\d+)&div=(\d+)/);
                if (divMatch) {
                    const lev = Number(divMatch[1]);
                    // level=1 é a Elite Division (não existe "0.1" no ManagerZone)
                    division = lev <= 1 ? 'Elite Division' : (lev - 1) + '.' + divMatch[2];
                    console.log('ZOE AutoRun: divisão reconstruída do URL (level=' + lev + '&div=' + divMatch[2] + '):', division);
                }
            }

            // URL sem level/div (ex.: hóquei): reconstruir a partir da divisão e validar que o calendário contém a nossa fed
            const ourFidRe = new RegExp('fid=' + ourFedId + '(?![0-9])');
            if (!ourFidRe.test(ajaxHtml) && division) {
                const divParts = division.split('.').map(n => parseInt(n, 10));
                if (divParts.length === 2 && !isNaN(divParts[0]) && !isNaN(divParts[1]) && divParts[1] >= 1) {
                    // divisão "X.Y" ↔ level=(X+1)&div=Y; testar também X e X-1
                    const candidates = [...new Set([divParts[0], divParts[0] + 1, divParts[0] - 1])].filter(l => l >= 1);
                    for (const lev of candidates) {
                        const candidateUrl = 'https://www.managerzone.com/ajax.php?p=federations&sub=schedule&level=' + lev + '&div=' + divParts[1] + '&sport=' + sport;
                        console.log('ZOE AutoRun: calendário sem fid=' + ourFedId + ', a tentar URL alternativo:', candidateUrl);
                        const candidateHtml = await fetchScheduleAjax(candidateUrl);
                        if (candidateHtml && ourFidRe.test(candidateHtml)) {
                            console.log('ZOE AutoRun: URL alternativo válido — level=' + lev + '&div=' + divParts[1]);
                            scheduleAjaxUrl = candidateUrl;
                            ajaxHtml = candidateHtml;
                            break;
                        }
                    }
                    if (!ourFidRe.test(ajaxHtml)) {
                        console.log('ZOE AutoRun: nenhum URL alternativo contém fid=' + ourFedId + ', a manter resposta original');
                    }
                }
                if (!season) {
                    const seasonRetry = ajaxHtml.match(/data-season='(\d+)'[^>]*data-sub-season='(\d+)'/);
                    if (seasonRetry) season = seasonRetry[1] + '.' + seasonRetry[2];
                }
            }
            const levMatch = scheduleAjaxUrl.match(/level=(\d+)/);
            const dviMatch = scheduleAjaxUrl.match(/[?&]div=(\d+)/);
            const ajaxLevel = levMatch ? levMatch[1] : null;
            const ajaxDiv = dviMatch ? dviMatch[1] : null;

            const rounds = [];
            const now = Date.now();
            const currentYear = new Date().getFullYear();
            // formato antigo: "Jornada N - 07/08/2026 15:00" (numérico)
            const numDateRe = /(\d{1,2})[-.\/](\d{1,2})[-.\/](\d{4})\s+(\d{1,2}):(\d{2})/g;
            // formato novo: "Jornada N - Aug 7 2026, 15:00" (mês por extenso)
            const namedDateRe = /([A-Za-z]{3,9})\.?\s+(\d{1,2})\s*,?\s+(\d{4})\s*,?\s*(\d{1,2}):(\d{2})/g;
            const dateEntries = [];
            let dm;
            while ((dm = numDateRe.exec(ajaxHtml)) !== null) {
                dateEntries.push({ pos: dm.index, y: parseInt(dm[3], 10), mo: parseInt(dm[2], 10) - 1, d: parseInt(dm[1], 10), h: parseInt(dm[4], 10), min: parseInt(dm[5], 10) });
            }
            while ((dm = namedDateRe.exec(ajaxHtml)) !== null) {
                const mi = parseClashMonth(dm[1]);
                if (mi === null) continue;
                dateEntries.push({ pos: dm.index, y: parseInt(dm[3], 10), mo: mi, d: parseInt(dm[2], 10), h: parseInt(dm[4], 10), min: parseInt(dm[5], 10) });
            }
            const labelRe = /(?:Jornada|Round|Ronda)\s+(\d+)/g;
            let lm;
            while ((lm = labelRe.exec(ajaxHtml)) !== null) {
                const round = parseInt(lm[1], 10);
                const after = dateEntries
                    .filter(e => e.pos > lm.index && e.pos - lm.index < 200)
                    .sort((a, b) => a.pos - b.pos)[0];
                if (!after) continue;
                const y = after.y;
                if (y < currentYear - 1 || y > currentYear + 2) continue;
                const ts = new Date(y, after.mo, after.d, after.h, after.min, 0, 0).getTime();
                if (!rounds.find(r => r.ts === ts)) {
                    rounds.push({ ts, round });
                }
            }
            if (rounds.length === 0) {
                console.log('ZOE AutoRun: nenhuma jornada (formato de datas não reconhecido)');
                const plain = ajaxHtml.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').substring(0, 1500);
                console.log('ZOE AutoRun: [DEBUG] início do calendário:', plain);
                return null;
            }
            rounds.sort((a, b) => a.ts - b.ts);
            const next = findTargetRound(rounds, now);
            console.log('ZOE AutoRun: próxima jornada: #' + next.round, new Date(next.ts).toLocaleString());

            let rivalId = null, cid = null, rivalName = '';
            const roundLabel = 'Jornada ' + next.round;
            const roundIdx = ajaxHtml.indexOf(roundLabel);
            console.log('ZOE AutoRun: a procurar roundLabel =', roundLabel, 'encontrado em índice =', roundIdx);

            if (roundIdx >= 0) {
                const nextRoundLabel = 'Jornada ' + (next.round + 1);
                let contextEnd = ajaxHtml.indexOf(nextRoundLabel, roundIdx);
                if (contextEnd < 0) {
                    // A jornada alvo é a última do calendário, por isso não existe rótulo
                    // seguinte. A fatia tem de ir até ao fim da tabela dessa jornada: o
                    // corte fixo de 5000 chars ficava a meio da tabela (as linhas do fim,
                    // onde está a nossa fed, nunca eram lidas e a extração dava 0 linhas).
                    const tableEnd = ajaxHtml.indexOf('</table>', roundIdx);
                    const sliceEnd = tableEnd > roundIdx ? tableEnd : ajaxHtml.length;
                    contextEnd = ourFidRe.test(ajaxHtml.substring(roundIdx, sliceEnd)) ? sliceEnd : ajaxHtml.length;
                }
                const context = ajaxHtml.substring(roundIdx, contextEnd);
                console.log('ZOE AutoRun: contexto da jornada (primeiros 500 chars):', context.substring(0, 500));

                const rows = context.split('<tr').filter(r => r.includes('fid=' + ourFedId));
                console.log('ZOE AutoRun: linhas com fid=' + ourFedId + ' encontradas:', rows.length);

                // DEBUG (contagens apenas, sem HTML): distingue fatia da jornada errada,
                // corte por <tr que não apanha as linhas, e fid fora da linha do confronto.
                const sliceFids = [...new Set(context.match(/fid=(\d+)/g) || [])];
                console.log('ZOE AutoRun: [DEBUG] fatia len=' + context.length +
                    ' | blocos <tr=' + context.split('<tr').length +
                    ' | fids na fatia=' + JSON.stringify(sliceFids.slice(0, 12)));
                const ourPosInSlice = context.indexOf('fid=' + ourFedId);
                if (ourPosInSlice >= 0) {
                    console.log('ZOE AutoRun: [DEBUG] à volta do nosso fid:', context.substring(Math.max(0, ourPosInSlice - 120), ourPosInSlice + 200));
                }

                for (const row of rows) {
                    console.log('ZOE AutoRun: a analisar linha (primeiros 300 chars):', row.substring(0, 300));

                    // Extrair todos os fid= da linha
                    const fidM = row.match(/fid=(\d+)/gi);
                    console.log('ZOE AutoRun: todos os fid encontrados na linha:', fidM);

                    if (fidM && fidM.length > 0) {
                        const fids = fidM.map(f => f.split('=')[1]);
                        console.log('ZOE AutoRun: fids extraídos:', fids);

                        // O rival é o fid que não é o nosso
                        const rival = fids.find(f => f !== ourFedId);
                        if (rival) {
                            rivalId = rival;
                            console.log('ZOE AutoRun: rivalId definido =', rivalId);

                            // Tentar extrair o nome do rival (prioridade: title attribute, depois conteúdo)
                            // O title pode vir antes ou depois do fid, por isso busca qualquer ordem
                            const aTitleMatch = row.match(new RegExp('<a[^>]*fid=' + rivalId + '[^>]*title="([^"]+)"[^>]*>', 'i'));
                            const aTitleMatchReverse = row.match(new RegExp('<a[^>]*title="([^"]+)"[^>]*fid=' + rivalId + '[^>]*>', 'i'));
                            if (aTitleMatch) {
                                rivalName = aTitleMatch[1].trim();
                            } else if (aTitleMatchReverse) {
                                rivalName = aTitleMatchReverse[1].trim();
                            } else {
                                const aContentMatch = row.match(new RegExp('<a[^>]*fid=' + rivalId + '[^>]*>([\\s\\S]*?)</a>'));
                                if (aContentMatch) rivalName = aContentMatch[1].replace(/<[^>]*>/g, '').trim();
                            }

                            // Extrair cid se existir
                            const cidM = row.match(/sub=clash[&?]cid=(\d+)/);
                            if (cidM) cid = cidM[1];

                            break;
                        }
                    }
                }
                if (!cid) {
                    const ourPos = context.indexOf('fid=' + ourFedId);
                    if (ourPos >= 0) {
                        const ourContext = context.substring(ourPos, ourPos + 500);
                        const cidM = ourContext.match(/sub=clash[&?]cid=(\d+)/);
                        if (cidM) cid = cidM[1];
                    }
                }
            }
            console.log('ZOE AutoRun: extração do AJAX: rivalId =', rivalId, 'cid =', cid, 'rivalName =', rivalName);

            // Se temos um cid, buscar página Clash específica para extrair a divisão.
            // Também corre quando a divisão veio do URL como "0.x" (Elite mal reconstruída),
            // para que o título real da página Clash tenha prioridade.
            if (cid && (!division || /^0\./.test(division))) {
                console.log('ZOE AutoRun: a buscar página Clash específica para divisão, cid =', cid);
                const clashPageUrl = 'https://www.managerzone.com/?p=federations&sub=clash&cid=' + cid + '&changesport=' + sport + '&_nocache=' + Date.now();
                const clashPageHtml = await new Promise((resolve) => {
                    GM_xmlhttpRequest({
                        method: 'GET', url: clashPageUrl, timeout: 15000,
                        onload: (r) => resolve(r.responseText || ''),
                        onerror: () => resolve(''), ontimeout: () => resolve('')
                    });
                });
                console.log('ZOE AutoRun: Clash page HTML length:', clashPageHtml.length);
                if (clashPageHtml) {
                    const parser = new DOMParser();
                    const doc = parser.parseFromString(clashPageHtml, 'text/html');
                    const seasonPane = doc.querySelector('.top-pane__season');
                    const divisionLink = seasonPane?.querySelector('a[title*="ivis"], a[title*="ivisão"], a[title*="ivisión"], a[title*="ivision"]');
                    if (divisionLink) {
                        const titleText = divisionLink.getAttribute('title') || divisionLink.textContent || '';
                        console.log('ZOE AutoRun: [DEBUG] Clash page divLink titleText =', JSON.stringify(titleText));
                        const divNumMatch = titleText.match(/([\d.]+)\s*$/);
                        if (divNumMatch) division = divNumMatch[1];
                        else {
                            // Try number at beginning (e.g., '1.1º Divisão')
                            var preNumMatch = titleText.match(/([\d.]+)/);
                            if (preNumMatch) division = preNumMatch[1];
                            else division = titleText.trim();
                        }
                        console.log('ZOE AutoRun: divisão extraída da página Clash =', division);
                    }
                }
            }

            // Se não conseguiu obter rival/cid do AJAX e temos um cid do contexto, buscar página específica
            if ((!rivalId || !cid) && ourFedId) {
                console.log('ZOE AutoRun: extração do AJAX falhou, a buscar página geral do Clash da federação');
                const clashUrl = 'https://www.managerzone.com/?p=federations&sub=clash&changesport=' + sport + '&_nocache=' + Date.now();
                const clashHtml = await new Promise((resolve) => {
                    GM_xmlhttpRequest({
                        method: 'GET', url: clashUrl, timeout: 15000,
                        headers: { 'Referer': 'https://www.managerzone.com/?p=federations&sub=clash&changesport=' + sport },
                        onload: (r) => resolve(r.responseText || ''),
                        onerror: () => resolve(''), ontimeout: () => resolve('')
                    });
                });
                if (clashHtml && clashHtml.length > 200) {
                    const rival = extractRivalFedId(ourFedId, clashHtml);
                    if (rival) {
                        rivalId = rival;
                        console.log('ZOE AutoRun: rival obtido da página geral do Clash =', rivalId);
                    }
                }
            }

            const result = { round: next.round, ts: next.ts, season, division, lev: ajaxLevel, dvi: ajaxDiv, rivalId, cid, rivalName, allRounds: rounds, _timestamp: Date.now() };
            console.log('ZOE AutoRun: [DEBUG] round =', next.round, '| division =', JSON.stringify(division), '| season =', JSON.stringify(season), '| lev =', ajaxLevel, '| dvi =', ajaxDiv);
            console.log('ZOE AutoRun: dados da jornada:', result);
            GM_setValue(cacheKey, JSON.stringify(result));
            console.log('ZOE AutoRun: calendário guardado em cache');
            return result;
        } catch(e) {
            if (cached) {
                console.log('ZOE AutoRun: erro ao buscar, a usar cache como fallback');
                return cached;
            }
            console.log('ZOE AutoRun: erro ao buscar calendário:', e.message || e);
            return null;
        }
    }

    // A jornada do ManagerZone só muda quando a próxima COMEÇA. Nos dias
    // entre jornadas (antes do deadline), findTargetRound devolve a próxima
    // futura (ex.: #7) e todo o Lembrete do Desafio passava a dizer #7
    // enquanto a aba Sync e a página do Clash ainda são da #6: o LD enviado
    // na #6 nunca era reconhecido (a Sync tem Jornada 6) e o aviso voltava a
    // pedir o mesmo envio em qualquer página. Aqui a jornada ACTUAL é a
    // última que já começou; sem nenhuma começada, fica a que o calendário deu.
    function currentRoundOfKind_(roundInfo, now) {
        if (!roundInfo) return null;
        const all = roundInfo.allRounds || [];
        if (!all.length) return roundInfo;
        const t = (now === undefined) ? Date.now() : now;
        let actual = null;
        for (let i = 0; i < all.length; i++) {
            if (all[i].ts <= t && (!actual || all[i].ts > actual.ts)) actual = all[i];
        }
        if (!actual || String(actual.round) === String(roundInfo.round)) return roundInfo;
        console.log('ZOE AutoMsg: o calendário aponta para a jornada #' + roundInfo.round + ' (' +
            new Date(roundInfo.ts).toLocaleString() + '), mas a jornada actual ainda é a #' +
            actual.round + ' — a usar a #' + actual.round + ' até a #' + roundInfo.round + ' começar');
        const corrigido = Object.assign({}, roundInfo, { round: actual.round, ts: actual.ts });
        // O rival/cid do calendário são da próxima jornada: para a actual não
        // servem. O adversário vem da aba Sync e da página do Clash, como antes.
        corrigido.rivalId = null;
        corrigido.cid = null;
        corrigido.rivalName = '';
        return corrigido;
    }

    // fetchNextRoundData com a jornada actual (ver currentRoundOfKind_). É o que
    // o Lembrete do Desafio e o aviso do próprio usam: os dois falam da jornada
    // que está a correr, não da próxima.
    async function fetchCurrentRoundData(sport) {
        const dados = await fetchNextRoundData(sport);
        return currentRoundOfKind_(dados);
    }

    function getNextRoundFromList(rounds, currentRound) {
        if (!rounds || rounds.length === 0) return null;
        const idx = rounds.findIndex(r => r.round === currentRound);
        if (idx >= 0 && idx < rounds.length - 1) return rounds[idx + 1];
        return null;
    }

    // Calcula quando reavaliar o Lembrete do Desafio depois de uma jornada já
    // tratada. Para a última jornada da época não existe "próxima": reavalia-se
    // após o deadline (para apanhar a nova época) ou daqui a 6h se já passou.
    function computeAutoMsgNextCheckAfterSkip_(nextRound, afterSkipRound, offsetMs, now) {
        const allR = (nextRound && nextRound.allRounds) || [];
        const skipIdx = allR.findIndex(r => r.round === afterSkipRound);
        if (skipIdx >= 0 && skipIdx < allR.length - 1) {
            const fol = allR[skipIdx + 1];
            return { nextMs: fol.ts - offsetMs, reason: 'next-round', nextRound: fol };
        }
        const lastRef = (nextRound && nextRound.ts) || now;
        const afterDeadline = lastRef + 3600000;
        if (afterDeadline > now) {
            return { nextMs: afterDeadline, reason: 'last-round-after-deadline' };
        }
        return { nextMs: now + (6 * 3600000), reason: 'last-round-offseason' };
    }

    function ensureStatusCorner() {
        let corner = document.getElementById('zoe-status-corner');
        if (!corner) {
            corner = document.createElement('div');
            corner.id = 'zoe-status-corner';
            corner.style.cssText = 'position:fixed;bottom:10px;right:10px;z-index:999999;display:flex;flex-direction:column;align-items:flex-end;gap:4px;font-family:Arial,sans-serif;font-size:11px';
            document.body.appendChild(corner);
        }
        return corner;
    }

    function ensureAutoRunStatusEl(sport) {
        if (window._zoeAutoRunStatusEl && window._zoeAutoRunStatusEl.parentNode) {
            return window._zoeAutoRunStatusEl;
        }
        const el = document.createElement('div');
        el.id = 'zoe-autorun-status';
        el.style.cssText = 'padding:6px 12px;background:#1a1a2e;color:#4caf50;border:1px solid #4caf50;border-radius:6px;white-space:nowrap';
        el.title = t('autorunStatusTitle');
        ensureStatusCorner().appendChild(el);
        window._zoeAutoRunStatusEl = el;
        return el;
    }

    async function scheduleAutoRun(sport, skipRound) {
        const settings = getClashSettings(sport);
        if (!settings.autoRun || settings.autoRunBefore === 'none') {
            console.log('ZOE AutoRun: desativado');
            if (window._zoeAutoRunTimer) { clearTimeout(window._zoeAutoRunTimer); window._zoeAutoRunTimer = null; }
            if (window.location.search.includes('p=federations')) {
                ensureAutoRunStatusEl(sport).textContent = t('autorunInactive');
                ensureAutoRunStatusEl(sport).style.color = '#f44336';
                ensureAutoRunStatusEl(sport).style.borderColor = '#f44336';
            }
            return;
        }
        const offsetHours = parseInt(settings.autoRunBefore, 10) || 0;
        const offsetMs = offsetHours * 3600000;
        let nextRound = await fetchNextRoundData(sport);
        if (!nextRound) {
            console.log('ZOE AutoRun: não foi possível obter data, desativar');
            return;
        }
        if (skipRound && nextRound.round === skipRound) {
            console.log('ZOE AutoRun: jornada #' + nextRound.round + ' ja foi processada, a aguardar próxima...');
            // Find actual next round from schedule data
            const allR = nextRound.allRounds || [];
            const skipIdx = allR.findIndex(r => r.round === skipRound);
            let nextMs = null;
            if (skipIdx >= 0 && skipIdx < allR.length - 1) {
                const fol = allR[skipIdx + 1];
                nextMs = fol.ts - offsetMs;
                console.log('ZOE AutoRun: próxima jornada real: #' + fol.round + ' ' + new Date(fol.ts).toLocaleString());
            } else {
                nextMs = nextRound.ts + (7 * 86400000) - (offsetMs || 86400000);
                console.log('ZOE AutoRun: a usar fallback +7 dias para próxima jornada');
            }
            const delay2 = nextMs - Date.now();
            if (delay2 > 60000) {
                const fmt2 = formatHorasAte;
                console.log('ZOE AutoRun: reagendado para daqui ' + fmt2(delay2));
                if (window._zoeAutoRunTimer) clearTimeout(window._zoeAutoRunTimer);
                window._zoeAutoRunTimer = setTimeout(() => { startClashScreenshotFlow(true); }, delay2);
                if (window.location.search.includes('p=federations')) {
                    const el = ensureAutoRunStatusEl(sport);
                    el.textContent = 'AutoRun: ' + fmt2(delay2) + t('autorunUntilExecution');
                    el.style.color = '#4caf50';
                    el.style.borderColor = '#4caf50';
                }
            }
            return;
        }
        const nextRoundMs = nextRound.ts;
        const nowMs = Date.now();

        // Janela de 24h após o início da jornada
        const winStart = new Date(nextRoundMs);
        winStart.setHours(0, 0, 0, 0);
        const winStartMs = winStart.getTime();
        const winEnd = new Date(nextRoundMs);
        winEnd.setHours(winEnd.getHours() + 24, winEnd.getMinutes(), 0, 0); // 24h após o início
        const winEndMs = winEnd.getTime();
        const inWindow = nowMs >= winStartMs && nowMs <= winEndMs;

        let triggerMs = nextRoundMs - offsetMs;
        let forceRun = false;
        if (triggerMs <= nowMs) {
            if (nextRoundMs > nowMs) {
                if (!skipRound) {
                    console.log('ZOE AutoRun: janela do offset já passou mas a jornada ainda não começou, a executar...');
                    const ourId = getOurFedId();
                    if (ourId) {
                        const existing = await checkExistingClashPost(sport, ourId, nextRound);
                        if (existing.status === 'unknown') {
                            // Não sabemos se já há post. Correr o fluxo agora seria
                            // publicar às cegas; tentar de novo dentro de 5 minutos.
                            console.log('ZOE AutoRun: não foi possível confirmar se a jornada #' + nextRound.round + ' já tem post — nova tentativa em 5 min');
                            if (window._zoeAutoRunTimer) clearTimeout(window._zoeAutoRunTimer);
                            window._zoeAutoRunTimer = setTimeout(() => { scheduleAutoRun(sport).catch(function(e) { console.log('ZOE AutoRun: erro ao reagendar:', e && e.message); }); }, 5 * 60 * 1000);
                            return;
                        }
                        if (existing.status === 'found') {
                            console.log('ZOE AutoRun: jornada #' + existing.round + ' ja tem post, reagendar silenciosamente...');
                            await scheduleAutoRun(sport, existing.round);
                            return;
                        }
                    }
                    triggerMs = nowMs;
                    forceRun = true;
                } else {
                    console.log('ZOE AutoRun: jornada #' + nextRound.round + ' na janela, a aguardar proxima...');
                    const nextAfter1 = getNextRoundFromList(nextRound.allRounds, nextRound.round);
                    triggerMs = nextAfter1 ? nextAfter1.ts - offsetMs : nextRoundMs + (7 * 86400000) - offsetMs;
                }
            } else if (inWindow) {
                console.log('ZOE AutoRun: jornada já começou mas ainda dentro da janela de 2 dias, a executar...');
                const ourId = getOurFedId();
                if (ourId) {
                    const existing = await checkExistingClashPost(sport, ourId, nextRound);
                    if (existing.status === 'unknown') {
                        // Não sabemos se já há post. Correr o fluxo agora seria
                        // publicar às cegas; tentar de novo dentro de 5 minutos.
                        console.log('ZOE AutoRun: não foi possível confirmar se a jornada #' + nextRound.round + ' já tem post — nova tentativa em 5 min');
                        if (window._zoeAutoRunTimer) clearTimeout(window._zoeAutoRunTimer);
                        window._zoeAutoRunTimer = setTimeout(() => { scheduleAutoRun(sport).catch(function(e) { console.log('ZOE AutoRun: erro ao reagendar:', e && e.message); }); }, 5 * 60 * 1000);
                        return;
                    }
                    if (existing.status === 'found') {
                        console.log('ZOE AutoRun: jornada #' + existing.round + ' ja tem post, reagendar silenciosamente...');
                        await scheduleAutoRun(sport, existing.round);
                        return;
                    }
                }
                triggerMs = nowMs;
                forceRun = true;
            } else {
                console.log('ZOE AutoRun: fora da janela de 2 dias, a aguardar próxima...');
                const nextAfter2 = getNextRoundFromList(nextRound.allRounds, nextRound.round);
                triggerMs = nextAfter2 ? nextAfter2.ts - offsetMs : nextRoundMs + (7 * 86400000) - offsetMs;
            }
        }
        const delay = triggerMs - nowMs;
        if (delay < 60000 && !forceRun) {
            console.log('ZOE AutoRun: menos de 1 minuto, ignorar');
            return;
        }
        const fmt = formatHorasAte;
        if (!forceRun) console.log('ZOE AutoRun: agendado para', new Date(triggerMs).toLocaleString(), '(daqui ' + fmt(delay) + ')');
        if (window._zoeAutoRunTimer) clearTimeout(window._zoeAutoRunTimer);
        if (forceRun) {
            console.log('ZOE AutoRun: a executar fluxo automático...');
            startClashScreenshotFlow(true);
            return;
        }
        window._zoeAutoRunTimer = setTimeout(() => {
            console.log('ZOE AutoRun: a executar fluxo automático...');
            startClashScreenshotFlow(true);
        }, delay);
        if (window.location.search.includes('p=federations')) {
            const el = ensureAutoRunStatusEl(sport);
            el.textContent = 'AutoRun: ' + fmt(delay) + t('autorunUntilExecution');
            el.style.color = '#4caf50';
            el.style.borderColor = '#4caf50';
        }
    }

    // --- Auto-Mensagem (independente do AutoRun) ---

    function normalizeRoundState_(roundInfo) {
        if (roundInfo && typeof roundInfo === 'object') {
            return {
                round: roundInfo.round,
                season: roundInfo.season || '',
                division: roundInfo.division || '',
                ts: roundInfo.ts || 0
            };
        }
        return { round: roundInfo, season: '', division: '', ts: 0 };
    }
    function roundStateMatches_(state, roundInfo, opts) {
        const info = normalizeRoundState_(roundInfo);
        if (!state || state.round !== info.round) return false;
        const hasSeason = state.season !== undefined && state.season !== null && String(state.season) !== '';
        const hasDivision = state.division !== undefined && state.division !== null && String(state.division) !== '';
        if (hasSeason && info.season && String(state.season) !== String(info.season)) return false;
        // Division can change on MZ site without the round changing — warn but don't fail
        if (hasDivision && info.division && String(state.division) !== String(info.division)) {
            console.log('ZOE AutoMsg: divisão mudou de "' + state.division + '" para "' + info.division + '" na jornada #' + state.round + ', mas considerando como mesma jornada');
        }
        // A referência temporal da jornada pode ser o início da jornada (calendário)
        // ou o deadline do fim da jornada (página do Clash). Se mudou de forma
        // material, é uma janela diferente: sem isto, um estado gravado com o
        // início do calendário bloqueava o lembrete da janela do deadline.
        const stateRefTs = Number(state.roundTs || 0);
        const infoRefTs = Number(info.ts || 0);
        if (stateRefTs && infoRefTs && Math.abs(stateRefTs - infoRefTs) > 3600000) {
            if (opts && opts.ignoreRefTs) {
                console.log('ZOE AutoMsg: referência da jornada #' + state.round + ' mudou, mas mantendo os managers já marcados');
            } else if (infoRefTs > stateRefTs) {
                // A referência avançou (início do calendário → deadline do Clash):
                // é uma nova janela, deixa o lembrete disparar.
                console.log('ZOE AutoMsg: referência da jornada #' + state.round + ' avançou de "' + new Date(stateRefTs).toLocaleString() + '" para "' + new Date(infoRefTs).toLocaleString() + '", a considerar como nova janela');
                return false;
            } else {
                // A referência recuou (ex.: deadline indisponível e passou-se a
                // usar o início do calendário): manter o estado para não reenviar
                // uma mensagem que já foi entregue nesta jornada.
                console.log('ZOE AutoMsg: referência da jornada #' + state.round + ' recuou de "' + new Date(stateRefTs).toLocaleString() + '" para "' + new Date(infoRefTs).toLocaleString() + '", a manter como mesma janela');
            }
        }
        if (!hasSeason && !hasDivision && state.roundTs === undefined) {
            const stateTs = Number(state.ts || 0);
            if (!stateTs || Date.now() - stateTs > 7 * 86400000) return false;
        }
        return true;
    }
    function getAutoMsgSentState(sport, roundInfo) {
        try {
            const raw = GM_getValue('zoe_automessage_sent_' + sport, 'null');
            const v = JSON.parse(raw);
            return roundStateMatches_(v, roundInfo) ? v : null;
        } catch(e) { return null; }
    }
    function saveAutoMsgSentState(sport, roundInfo) {
        const info = normalizeRoundState_(roundInfo);
        GM_setValue('zoe_automessage_sent_' + sport, JSON.stringify({ round: info.round, season: info.season, division: info.division, roundTs: info.ts, ts: Date.now() }));
    }
    function getAutoMsgSentManagers(sport, roundInfo) {
        try {
            const raw = GM_getValue('zoe_automessage_sentmanagers_' + sport, 'null');
            const v = JSON.parse(raw);
            // Tal como o estado da jornada, os managers marcados só contam para a
            // mesma janela de referência. Quando a referência avança (início do
            // calendário → deadline do Clash) é uma NOVA janela de lembrete: quem
            // continua em falta deve voltar a aparecer na modal. Quando a
            // referência recua, mantém-se o estado para não reenviar.
            return roundStateMatches_(v, roundInfo) && Array.isArray(v.uids) ? v.uids : [];
        } catch(e) { return []; }
    }
    function markAutoMsgManagerSent(sport, roundInfo, uid) {
        const info = normalizeRoundState_(roundInfo);
        const uids = getAutoMsgSentManagers(sport, roundInfo);
        if (uids.indexOf(uid) < 0) uids.push(uid);
        GM_setValue('zoe_automessage_sentmanagers_' + sport, JSON.stringify({ round: info.round, season: info.season, division: info.division, roundTs: info.ts, uids: uids }));
    }
    function getAutoMsgSkipRound(sport) {
        try {
            const raw = GM_getValue('zoe_automessage_skip_' + sport, 'null');
            const v = JSON.parse(raw);
            if (!v || v.round === undefined) return null;
            // compatibilidade: gravações antigas só tinham { round, ts } onde ts era a data do cancelamento
            if (v.roundTs === undefined && v.ts) v.roundTs = v.ts;
            return v;
        } catch(e) { return null; }
    }
    function saveAutoMsgSkipRound(sport, round, roundTs) {
        GM_setValue('zoe_automessage_skip_' + sport, JSON.stringify({ round: round, roundTs: roundTs || 0, ts: Date.now() }));
        console.log('ZOE AutoMsg: jornada #' + round + ' marcada como cancelada (não volta a disparar nesta jornada)');
    }
    function clearAutoMsgState(sport) {
        GM_setValue('zoe_automessage_sent_' + sport, 'null');
        GM_setValue('zoe_automessage_sentmanagers_' + sport, 'null');
        GM_setValue('zoe_automessage_defer_' + sport, 'null');
        GM_setValue('zoe_automessage_skip_' + sport, 'null');
        GM_setValue('zoe_selfwarn_ack_' + sport, 'null');
        // "Avisa-me mais tarde" do aviso do próprio: sai do GM e do espelho,
        // senão a modal continuava adiada depois de se limpar o estado para
        // testar de novo (o primeiro valor lido é o do GM).
        GM_setValue(SELF_WARN_LATER_KEY + sport, 'null');
        // Adversário guardado por jornada (aba Sync). Também sai: era isto que
        // mantinha um nome errado "até ao fim da jornada" mesmo depois de o
        // utilizador limpar o estado para testar de novo.
        GM_setValue('zoe_rival_round_' + sport, 'null');
        // Espelhos do adiamento (localStorage): saem também, senão a modal
        // continuava adiada por um prazo já limpo no GM.
        zoeMirrorSet('zoe_automessage_defer_' + sport, null);
        zoeMirrorSet(SELF_WARN_LATER_KEY + sport, null);
        console.log('ZOE AutoMsg: estado limpo para o desporto "' + sport + '"');
    }
    unsafeWindow.zoeClearAutoMsgSent = function(sport) {
        const sp = sport || 'soccer';
        clearAutoMsgState(sp);
        // Voltar a armar já o lembrete: é esse fluxo que abre o aviso do próprio
        // (o aviso não nasce sozinho — só é pedido pelo Lembrete do Desafio, ou
        // retomado de um "avisa-me mais tarde"/pendente que acabou de ser
        // limpo). Sem isto, depois de limpar o estado não aparecia nada até ao
        // próximo agendamento/página.
        setTimeout(function() {
            scheduleAutoMessage(sp).catch(function(e) {
                console.log('ZOE AutoMsg: erro ao reagendar depois de limpar:', e);
            });
        }, 1500);
        console.log('ZOE AutoMsg: estado limpo — lembrete e aviso do próprio voltam a ser avaliados');
        return 'ZOE AutoMsg: estado limpo';
    };
    // O GM_getValue pode ficar com a cópia desta aba e não ver o adiamento feito
    // noutra aba/separador: a modal voltava antes do prazo porque cada aba só
    // conhecia o seu próprio adiamento. O localStorage é síncrono e partilhado
    // por todas as abas do site, por isso fica como espelho dos adiamentos. O
    // valor mais recente (ts) manda; sem ts, o prazo mais longo.
    function zoeMirrorSet(key, obj) {
        try { if (obj === null || obj === undefined) localStorage.removeItem(key); else localStorage.setItem(key, JSON.stringify(obj)); } catch(e) {}
    }
    function getAutoMsgDeferUntil(sport, round) {
        try {
            const key = 'zoe_automessage_defer_' + sport;
            let espelho = null;
            try { const lv = localStorage.getItem(key); espelho = lv ? JSON.parse(lv) : null; } catch(e) { espelho = null; }
            // O mais recente manda: ts maior; sem ts, o prazo mais longo.
            let v = JSON.parse(GM_getValue(key, 'null'));
            if (!v) v = espelho;
            else if (espelho) {
                const tg = Number(v.ts || 0), te = Number(espelho.ts || 0);
                if (te > tg || (te === tg && Number(espelho.until || 0) > Number(v.until || 0))) v = espelho;
            }
            if (v && String(v.round) === String(round) && v.until && v.until > Date.now()) return v.until;
        } catch(e) {}
        return 0;
    }
    function saveAutoMsgDefer(sport, round, until) {
        const registo = JSON.stringify({ round: round, until: until, ts: Date.now() });
        GM_setValue('zoe_automessage_defer_' + sport, registo);
        zoeMirrorSet('zoe_automessage_defer_' + sport, JSON.parse(registo));
        console.log('ZOE AutoMsg: adiamento manual activo até ' + new Date(until).toLocaleTimeString() + ' (foco da janela e reagendamentos não antecipam)');
        // O temporizador dos 10 min morre se a página for fechada ou mudar de
        // URL a meio do prazo: o vigia garante que o lembrete volta na mesma.
        try { startAutoMsgDeferWatch(sport || detectCurrentSport()); } catch(e) {}
    }
    // Registo do adiamento manual tal como está guardado, mesmo já cumprido.
    // O getAutoMsgDeferUntilAnyRound devolve 0 tanto para "nunca houve
    // adiamento" como para "o adiamento já passou"; aqui essa diferença conta.
    function getAutoMsgDeferRecord(sport) {
        try {
            const key = 'zoe_automessage_defer_' + (sport || detectCurrentSport());
            let espelho = null;
            try { const lv = localStorage.getItem(key); espelho = lv ? JSON.parse(lv) : null; } catch(e) { espelho = null; }
            let v = JSON.parse(GM_getValue(key, 'null'));
            if (!v) v = espelho;
            else if (espelho) {
                const tg = Number(v.ts || 0), te = Number(espelho.ts || 0);
                if (te > tg || (te === tg && Number(espelho.until || 0) > Number(v.until || 0))) v = espelho;
            }
            if (!v || !v.until) return null;
            return v;
        } catch(e) { return null; }
    }
    function clearAutoMsgDefer(sport) {
        try {
            const key = 'zoe_automessage_defer_' + (sport || detectCurrentSport());
            GM_setValue(key, 'null');
            zoeMirrorSet(key, null);
        } catch(e) {}
    }
    // Rede de segurança do "adiar 10 minutos": o prazo fica guardado (GM +
    // localStorage) e este vigia, presente em qualquer página do MZ, abre o
    // lembrete quando ele passa — mesmo que a página que recebeu o clique
    // tenha sido fechada antes do fim dos 10 min. Dispara uma vez só.
    function startAutoMsgDeferWatch(sport) {
        try { if (window.__zoeAutoMsgDeferWatch) clearInterval(window.__zoeAutoMsgDeferWatch); } catch(e) {}
        window.__zoeAutoMsgDeferWatch = setInterval(function() {
            try {
                const rec = getAutoMsgDeferRecord(sport);
                if (!rec) {
                    clearInterval(window.__zoeAutoMsgDeferWatch);
                    window.__zoeAutoMsgDeferWatch = null;
                    return;
                }
                const agora = Date.now();
                const until = Number(rec.until || 0);
                if (agora < until) return;
                // Prazo de outra jornada (mais de 2h): não força nada.
                if (agora - until > 2 * 3600000) return;
                clearInterval(window.__zoeAutoMsgDeferWatch);
                window.__zoeAutoMsgDeferWatch = null;
                console.log('ZOE AutoMsg: prazo do adiamento manual terminou (' + new Date(until).toLocaleTimeString() + ') — a abrir o lembrete');
                executeAutoMessage(sport, true);
            } catch(e) {}
        }, 20000);
    }
    // Prazo de um adiamento manual, seja qual for a jornada: serve para os
    // acordares que não conhecem a jornada (foco da janela, etc.).
    function getAutoMsgDeferUntilAnyRound(sport) {
        try {
            const key = 'zoe_automessage_defer_' + sport;
            let espelho = null;
            try { const lv = localStorage.getItem(key); espelho = lv ? JSON.parse(lv) : null; } catch(e) { espelho = null; }
            let v = JSON.parse(GM_getValue(key, 'null'));
            if (!v) v = espelho;
            else if (espelho) {
                const tg = Number(v.ts || 0), te = Number(espelho.ts || 0);
                if (te > tg || (te === tg && Number(espelho.until || 0) > Number(v.until || 0))) v = espelho;
            }
            if (v && v.until && v.until > Date.now()) return v.until;
        } catch(e) {}
        return 0;
    }
    // Remove o "acordar quando a janela ganhar foco" que o autoMsgDefer instala.
    // Sem isto o listener ficava para sempre: qualquer clique na página relançava
    // o lembrete 2 s depois, mesmo com um adiamento manual a decorrer.
    function clearAutoMsgWake() {
        if (!window.__zoeAutoMsgWake) return;
        try { window.removeEventListener('focus', window.__zoeAutoMsgWake); } catch(e) {}
        try { document.removeEventListener('visibilitychange', window.__zoeAutoMsgWake); } catch(e) {}
        window.__zoeAutoMsgWake = null;
    }

    // --- Estado do Chat (mensagens por manager, independente da Auto-Mensagem) ---

    function getChatSentState(sport, roundInfo) {
        try {
            const raw = GM_getValue('zoe_chat_sent_' + sport, 'null');
            const v = JSON.parse(raw);
            return roundStateMatches_(v, roundInfo) ? v : null;
        } catch(e) { return null; }
    }
    function saveChatSentState(sport, roundInfo) {
        const info = normalizeRoundState_(roundInfo);
        GM_setValue('zoe_chat_sent_' + sport, JSON.stringify({ round: info.round, season: info.season, division: info.division, roundTs: info.ts, ts: Date.now() }));
    }
    function getChatSentManagers(sport, roundInfo) {
        try {
            const raw = GM_getValue('zoe_chat_sentmanagers_' + sport, 'null');
            const v = JSON.parse(raw);
            return roundStateMatches_(v, roundInfo) && Array.isArray(v.uids) ? v.uids : [];
        } catch(e) { return []; }
    }
    function markChatManagerSent(sport, roundInfo, uid) {
        const info = normalizeRoundState_(roundInfo);
        const uids = getChatSentManagers(sport, roundInfo);
        if (uids.indexOf(uid) < 0) uids.push(uid);
        GM_setValue('zoe_chat_sentmanagers_' + sport, JSON.stringify({ round: info.round, season: info.season, division: info.division, roundTs: info.ts, uids: uids }));
    }
    // exclusões de managers do Chat (uid -> motivo), persistidas entre jornadas
    function getChatExclusions(sport) {
        try {
            const raw = GM_getValue('zoe_chat_excluded_' + sport, 'null');
            const v = JSON.parse(raw);
            return v && typeof v === 'object' ? v : {};
        } catch(e) { return {};
        }
    }
    function saveChatExclusion(sport, uid, reason) {
        const ex = getChatExclusions(sport);
        ex[uid] = String(reason || '').trim();
        GM_setValue('zoe_chat_excluded_' + sport, JSON.stringify(ex));
    }
    function removeChatExclusion(sport, uid) {
        const ex = getChatExclusions(sport);
        if (ex[uid] !== undefined) {
            delete ex[uid];
            GM_setValue('zoe_chat_excluded_' + sport, JSON.stringify(ex));
        }
    }
    function clearChatState(sport) {
        GM_setValue('zoe_chat_sent_' + sport, 'null');
        GM_setValue('zoe_chat_sentmanagers_' + sport, 'null');
        console.log('ZOE Chat: estado limpo para o desporto "' + sport + '"');
    }
    unsafeWindow.zoeClearChatSent = function(sport) {
        clearChatState(sport || 'soccer');
        return 'ZOE Chat: estado limpo';
    };

    async function fetchClashPageView(sport, fid, cid) {
        if (!fid) return null;
        // Sem cid de propósito: o cid vem do calendário e pode apontar para o
        // confronto de outra jornada (era isso que fazia a página parecer "de
        // outra jornada" com o rival 3828 em vez do 20). A página genérica
        // ?p=federations&sub=clash já abre o confronto actual.
        let url = 'https://www.managerzone.com/?p=federations&sub=clash&fid=' + fid + '&changesport=' + sport;
        url += '&_nocache=' + Date.now();
        let html;
        try {
            html = await new Promise(resolve => {
                GM_xmlhttpRequest({
                    method: 'GET', url,
                    timeout: 15000,
                    headers: { 'Referer': 'https://www.managerzone.com/?p=federations&sub=clash&cid=' + (cid || '') + '&changesport=' + sport },
                    onload: (r) => resolve(r.responseText || ''),
                    onerror: () => resolve(''), ontimeout: () => resolve('')
                });
            });
        } catch(e) { return null; }
        if (!html || html.length < 200) {
            console.warn('ZOE AutoMsg: resposta vazia/curta do Clash (fid=' + fid + (cid ? ', cid=' + cid : '') + ', length=' + (html ? html.length : 0) + ')');
            return null;
        }
        if (html.indexOf('challenges-list--challenge') < 0) {
            console.warn('ZOE AutoMsg: vista do Clash sem tabela de desafios no HTML estático (fid=' + fid + (cid ? ', cid=' + cid : '') + ', length=' + html.length + ')');
            // a tabela de desafios é carregada por AJAX; se estivermos na própria página
            // do Clash, o DOM renderizado já a tem — usar o DOM atual como fallback
            let domHtml = null;
            try {
                if (window.location.search.indexOf('sub=clash') >= 0) {
                    domHtml = document.documentElement.outerHTML;
                    if (domHtml && domHtml.indexOf('challenges-list--challenge') >= 0) {
                        console.log('ZOE AutoMsg: a usar DOM atual como fallback para a vista do Clash (fid=' + fid + ', length=' + domHtml.length + ')');
                        return domHtml;
                    }
                }
            } catch(e) {
                console.warn('ZOE AutoMsg: erro a usar DOM como fallback:', e.message);
            }
            const tPos = html.indexOf('class="team-name"');
            const uPos = html.indexOf('class="username"');
            const gPos = html.indexOf('flex-grow-1');
            const probe = tPos >= 0 ? tPos : (uPos >= 0 ? uPos : gPos);
            console.log('ZOE AutoMsg: [DEBUG] snippet do Clash (fid=' + fid + '):', probe >= 0 ? html.substring(Math.max(0, probe - 800), probe + 2000) : html.substring(0, 1500));
            return null;
        }
        console.log('ZOE AutoMsg: vista do Clash obtida (fid=' + fid + (cid ? ', cid=' + cid : '') + ', length=' + html.length + ')');
        return html;
    }

    // --- Deteção do deadline do fim da jornada atual (página do Clash) ---

    function parseClashMonth(s) {
        const map = {
            jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
            fev: 1, mai: 4, ago: 7, set: 8, out: 9, dez: 11,
            ene: 0, dic: 11
        };
        const k = String(s).toLowerCase().replace(/[^a-z]/g, '');
        return (map[k] !== undefined) ? map[k] : null;
    }

    function parseClashDeadlineEnd(html) {
        if (!html) return null;
        const dm = html.match(/top-pane__deadline[\s\S]*?>([\s\S]*?)<\/div>/i);
        if (!dm) return null;
        const text = dm[1].replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
        const dateRe = /([A-Za-z\u00C0-\u00FF]+)\s+(\d{1,2})\s+(\d{4}),\s*(\d{1,2}):(\d{2})/g;
        const found = [];
        let m;
        while ((m = dateRe.exec(text)) !== null) found.push(m);
        if (found.length < 2) {
            console.warn('ZOE AutoMsg: datas do deadline não encontradas no texto: "' + text + '"');
            return null;
        }
        // o fim da jornada é a 2ª data do intervalo "Início - Fim"
        const end = found[found.length - 1];
        const month = parseClashMonth(end[1]);
        if (month === null) {
            console.warn('ZOE AutoMsg: mês não reconhecido no deadline: ' + end[1]);
            return null;
        }
        return new Date(parseInt(end[3], 10), month, parseInt(end[2], 10), parseInt(end[4], 10), parseInt(end[5], 10)).getTime();
    }

    async function fetchClashDeadlineEnd(sport) {
        let ourId = getOurFedId();
        if (!ourId) ourId = extractOurFedIdFromSelectVal();
        if (!ourId) {
            const m = window.location.search.match(/[?&]fid=(\d+)/);
            if (m) ourId = m[1];
        }
        if (!ourId) {
            console.log('ZOE AutoMsg: sem fed ID para obter o deadline do Clash');
            return null;
        }
        if (window._zoeClashDeadlineCache && window._zoeClashDeadlineCache.sport === sport && (Date.now() - window._zoeClashDeadlineCache.fetched) < 600000) {
            return window._zoeClashDeadlineCache.ts;
        }
        const url = 'https://www.managerzone.com/?p=federations&sub=clash&fid=' + ourId + '&changesport=' + sport + '&_nocache=' + Date.now();
        let html;
        try {
            html = await new Promise((resolve) => {
                GM_xmlhttpRequest({
                    method: 'GET', url,
                    timeout: 15000,
                    headers: { 'Referer': 'https://www.managerzone.com/?p=federations&sub=clash&fid=' + ourId + '&changesport=' + sport },
                    onload: (r) => resolve(r.responseText || ''),
                    onerror: () => resolve(''), ontimeout: () => resolve('')
                });
            });
        } catch(e) { return null; }
        if (!html || html.length < 200) {
            console.warn('ZOE AutoMsg: resposta vazia/curta do Clash (deadline), length=' + (html ? html.length : 0));
            return null;
        }
        const ts = parseClashDeadlineEnd(html);
        if (ts) {
            window._zoeClashDeadlineCache = { sport: sport, ts: ts, fetched: Date.now() };
        }
        console.log('ZOE AutoMsg: deadline do fim da jornada (do Clash):', ts ? new Date(ts).toLocaleString() : 'não detetado');
        return ts;
    }

    // Resolve a referência temporal da jornada usada pelo Lembrete do Desafio.
    // Prefere o deadline do fim da jornada (Clash); se não existir, usa o início
    // da jornada do calendário. É usada tanto no agendamento como no envio, para
    // que o estado "já enviada" fique sempre gravado com a mesma referência.
    async function resolveAutoMsgReference(sport, nextRound, preloadedDeadline) {
        const calTs = (nextRound && nextRound.ts) ? Number(nextRound.ts) : 0;
        const round = nextRound ? nextRound.round : null;
        const season = nextRound ? String(nextRound.season || '') : '';
        // Reutilizar a referência já resolvida para esta mesma jornada/época.
        // Evita um pedido extra ao MZ no momento do envio e, sobretudo, evita
        // que uma falha momentânea do deadline faça recuar a referência e
        // bloqueie o envio como "já enviada".
        const remembered = window._zoeAutoMsgRef;
        if (remembered && remembered.usedDeadline && remembered.sport === sport && remembered.round === round &&
            String(remembered.season || '') === season && remembered.refTs &&
            (Date.now() - remembered.at) < 12 * 3600000) {
            return {
                calTs: calTs,
                deadline: remembered.deadline || remembered.refTs,
                refTs: remembered.refTs,
                usedDeadline: !!remembered.usedDeadline
            };
        }
        let deadline;
        if (typeof preloadedDeadline !== 'undefined') {
            // Já foi tentado obter antes (pode ter vindo null); não repetir o pedido.
            deadline = preloadedDeadline;
        } else {
            try { deadline = await fetchClashDeadlineEnd(sport); } catch(e) { deadline = null; }
        }
        // Só aceitar o deadline se for plausível para esta jornada: o fim de uma
        // jornada fica no máximo ~8 dias depois do início da jornada no calendário.
        // Isto evita que o deadline de outra época sobrescreva a referência.
        const deadlineOk = !!(deadline && deadline > 0 && (!calTs || (deadline >= calTs - 86400000 && deadline <= calTs + 8 * 86400000)));
        const result = {
            calTs: calTs,
            deadline: deadline,
            refTs: deadlineOk ? deadline : calTs,
            usedDeadline: deadlineOk
        };
        // Só memorizar quando a referência vem mesmo do deadline. Se houve
        // fallback para o calendário (deadline indisponível), não memorizar,
        // para que a próxima tentativa volte a pedir o deadline ao MZ.
        if (result.refTs && result.usedDeadline) {
            window._zoeAutoMsgRef = {
                sport: sport, round: round, season: season,
                refTs: result.refTs, deadline: result.deadline,
                usedDeadline: result.usedDeadline, at: Date.now()
            };
        }
        return result;
    }

    function parseClashViewOwnMembers(html) {
        // na vista 'Desafios adversários' (fid = rival), o 1º div de cada tr
        // com a classe 'flex-nowrap challenges-list--challenge' contém os nossos membros.
        // Só é Membro Principal se o símbolo aparecer ANTES do nome do nosso manager;
        // símbolos de managers adversários (que aparecem depois do nome) não contam.
        const members = [];
        const rowRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
        const badgeRe = /superuser-icon|fa-universal-access/i;
        const nameLinkRe = /<a[^>]*class="username"[^>]*>/i;
        let rm;
        while ((rm = rowRe.exec(html)) !== null) {
            const row = rm[1];
            const ci = row.indexOf('challenges-list--challenge');
            if (ci < 0) continue;
            const chunk = row.substring(ci);
            const uidMatch = chunk.match(/href="[^"]*p=profile(?:&amp;|&)uid=(\d+)[^"]*"/i);
            const nameMatch = chunk.match(/<a[^>]*class="username"[^>]*>([\s\S]*?)<\/a>/i);
            if (!uidMatch || !nameMatch) continue;
            const uid = uidMatch[1];
            const name = decodeManagerNameEntities_(nameMatch[1].replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
            if (!uid || !name) continue;
            if (members.find(x => x.uid === uid)) continue;
            // o nome da equipa está logo a seguir ao username (mesmo flex-grow-1)
            const chunkAfterUser = chunk.substring(nameMatch.index + nameMatch[0].length);
            const teamMatch = chunkAfterUser.match(/<a[^>]*class="team-name"[^>]*>([\s\S]*?)<\/a>/i);
            const team = teamMatch ? decodeManagerNameEntities_(teamMatch[1].replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim() : '';
            // o primeiro link de username é o do nosso manager (no 1º div);
            // o badge só conta se aparecer antes desse nome
            const nm = nameLinkRe.exec(chunk);
            const isMain = nm ? badgeRe.test(chunk.substring(0, nm.index)) : false;
            members.push({ uid: uid, name: name, team: team, isMain: isMain, played: false });
        }
        return members;
    }

    // Normalização de nomes de managers: as páginas da federação e do Clash
    // podem devolver o mesmo nome com entidades HTML diferentes (&nbsp;, &amp;),
    // espaços a mais ou capitalização diferente. Sem isto, um manager que já
    // jogou podia ser contado como 0 desafios e aparecer por engano na modal.
    function decodeManagerNameEntities_(s) {
        const named = {
            aacute: 'á', agrave: 'à', acirc: 'â', atilde: 'ã', auml: 'ä',
            eacute: 'é', egrave: 'è', ecirc: 'ê', euml: 'ë',
            iacute: 'í', igrave: 'ì', icirc: 'î', iuml: 'ï',
            oacute: 'ó', ograve: 'ò', ocirc: 'ô', otilde: 'õ', ouml: 'ö',
            uacute: 'ú', ugrave: 'ù', ucirc: 'û', uuml: 'ü',
            ccedil: 'ç', ntilde: 'ñ',
            Aacute: 'Á', Agrave: 'À', Acirc: 'Â', Atilde: 'Ã', Auml: 'Ä',
            Eacute: 'É', Egrave: 'È', Ecirc: 'Ê', Euml: 'Ë',
            Iacute: 'Í', Igrave: 'Ì', Icirc: 'Î', Iuml: 'Ï',
            Oacute: 'Ó', Ograve: 'Ò', Ocirc: 'Ô', Otilde: 'Õ', Ouml: 'Ö',
            Uacute: 'Ú', Ugrave: 'Ù', Ucirc: 'Û', Uuml: 'Ü',
            Ccedil: 'Ç', Ntilde: 'Ñ'
        };
        return String(s || '')
            .replace(/&nbsp;/gi, ' ')
            .replace(/&amp;/gi, '&')
            .replace(/&lt;/gi, '<')
            .replace(/&gt;/gi, '>')
            .replace(/&quot;/gi, '"')
            .replace(/&#0*39;|&apos;/gi, "'")
            .replace(/&([a-zA-Z]+);/g, (m, name) => (Object.prototype.hasOwnProperty.call(named, name) ? named[name] : m))
            .replace(/&#x([0-9a-f]+);/gi, (m, h) => {
                try { return String.fromCharCode(parseInt(h, 16)); } catch(e) { return m; }
            })
            .replace(/&#(\d+);/g, (m, d) => {
                try { return String.fromCharCode(parseInt(d, 10)); } catch(e) { return m; }
            });
    }
    function normalizeManagerName_(s) {
        return decodeManagerNameEntities_(String(s || '').replace(/<[^>]*>/g, ''))
            .replace(/\s+/g, ' ')
            .trim()
            .toLowerCase();
    }

    function parseClashViewPlayedCounts(html) {
        // na vista 'Nossos desafios' (fid = nosso), o 2º div ('.challenges')
        // de cada tr contém os nomes dos nossos membros que já jogaram
        const counts = {};
        const nameRe = /<div[^>]*class="[^"]*challenges--name[^"]*"[^>]*>([\s\S]*?)<\/div>/gi;
        let m;
        while ((m = nameRe.exec(html)) !== null) {
            const inner = m[1];
            const userMatch = inner.match(/<(?:span|a|b)[^>]*class="[^"]*username[^"]*"[^>]*>([\s\S]*?)<\/(?:span|a|b)>/i);
            let name = userMatch ? userMatch[1] : inner;
            name = name.replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
            if (!name) continue;
            const key = normalizeManagerName_(name);
            if (!key) continue;
            counts[key] = (counts[key] || 0) + 1;
        }
        return counts;
    }

    // Equipa adversária que o nosso manager defronta nesta jornada, a partir da
    // página do Clash: cada <tr> traz o adversário em
    // .challenges-list--challenge (a equipa da federação rival) e, em
    // .challenges--name, as nossas equipas que o desafiaram. Procura a linha
    // onde aparece a nossa equipa e devolve o adversário dessa linha.
    function extractClashOpponentTeam(html, myTeam) {
        const alvo = clashNormName(myTeam);
        if (!html || !alvo) return '';
        const limpar = (s) => String(s == null ? '' : s)
            .replace(/<[^>]*>/g, '')
            .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
            .replace(/&quot;/g, '"').replace(/&#0*39;/g, "'")
            .replace(/\s+/g, ' ').trim();
        const rows = String(html).split(/<tr\b/i);
        for (const row of rows) {
            const rivalM = row.match(/challenges-list--challenge[\s\S]*?class="team-name"[^>]*>([\s\S]*?)<\/a>/i);
            if (!rivalM) continue;
            // Podem existir dois blocks (membro principal com dois desafios).
            const blocos = row.match(/challenges--name[\s\S]*?(?=challenges--result|<\/td|$)/gi) || [];
            for (const bloco of blocos) {
                const t = bloco.match(/class="team-name"[^>]*>([\s\S]*?)<\/(?:a|span)>/i);
                if (!t) continue;
                if (clashNormName(limpar(t[1])) !== alvo) continue;
                return limpar(rivalM[1]);
            }
        }
        return '';
    }

    // Nome da federação rival a partir do HTML do Clash: a tabela
    // .clash-standings tem um link .fed_link por federação (fid no href e nome no
    // title). É esta a fonte fiável — o nome que o calendário dá já apareceu
    // trocado (mostrava uma federação que não era a adversária desta jornada).
    // Mesma ideia, mas a partir da página aberta: os links .fed_link da tabela
    // .clash-standings. Prefere o fid do rival desta jornada; sem fid, o
    // primeiro que não seja a nossa federação (como no HTML).
    function clashRivalFedNameFromPage(rivalFedId, ourFedId) {
        try {
            const nosso = String(ourFedId || '').trim();
            const alvo = String(rivalFedId || '').trim();
            let primeiro = '';
            const links = document.querySelectorAll('.clash-standings .fed_link');
            for (const link of links) {
                const m = (link.href || '').match(/fid=(\d+)/);
                if (!m) continue;
                const fid = m[1];
                if (nosso && fid === nosso) continue;
                const nome = String(link.getAttribute('title') || link.textContent || '')
                    .replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
                if (!nome || isFedPlaceholderName(nome)) continue;
                if (alvo && fid === alvo) return nome;
                if (!primeiro) primeiro = nome;
            }
            return primeiro;
        } catch(e) { return ''; }
    }

    function extractRivalFedNameFromClashHtml(html, ourFedId) {
        if (!html) return '';
        const limpar = (s) => String(s == null ? '' : s)
            .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"')
            .replace(/&#0*39;/g, "'").replace(/<[^>]*>/g, '')
            .replace(/\s+/g, ' ').trim();
        const nosso = String(ourFedId || '').trim();
        const re = /<a[^>]*class="[^"]*fed_link[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;
        let m;
        while ((m = re.exec(html)) !== null) {
            const fid = (m[0].match(/fid=(\d+)/) || [])[1];
            if (!fid) continue;
            if (nosso && fid === nosso) continue;
            const atr = m[0].match(/title="([^"]+)"/i);
            const nome = limpar(atr ? atr[1] : m[1]);
            if (!nome || isFedPlaceholderName(nome)) continue;
            return nome;
        }
        return '';
    }

    function deriveClashFedIds(nextRound) {
        let ourId = getOurFedId();
        if (!ourId) ourId = extractOurFedIdFromSelectVal();
        if (!ourId) {
            const urlMatch = window.location.search.match(/[?&]fid=(\d+)/);
            if (urlMatch) ourId = urlMatch[1];
        }
        // o cid só é válido na própria página do Clash (sub=clash);
        // em qualquer outra página (ex.: ?p=federations) deteta-se o clash ATUAL
        const isClashPage = /sub=clash/.test(window.location.search);
        const urlCidMatch = isClashPage ? window.location.search.match(/[?&]cid=(\d+)/) : null;
        const cid = urlCidMatch ? urlCidMatch[1] : null;
        let rivalId = null;
        if (!rivalId && nextRound && nextRound.rivalId) rivalId = String(nextRound.rivalId);
        if (!ourId || !rivalId) {
            const values = [];
            const opts = document.querySelectorAll('#federation-select option');
            for (const o of opts) {
                const v = (o.value || '').trim();
                if (/^\d+$/.test(v)) values.push(v);
            }
            if (!ourId && values.length > 0) ourId = values[0];
            if (!rivalId && ourId) {
                const found = values.find(v => v !== ourId);
                if (found) rivalId = found;
            }
        }
                return { ourId: ourId ? String(ourId) : null, rivalId: rivalId ? String(rivalId) : null, cid: cid };
    }

    // As duas federações do Clash a partir do HTML obtido por GM_xmlhttpRequest.
    // O #federation-select da página do Clash traz exatamente as duas opções
    // ("Nossos desafios" / "Desafios adversários"); é esta a fonte usada para
    // confirmar que a página corresponde à jornada que vai ser tratada.
    // Entre jornadas, a página genérica (sem cid) ainda mostra o confronto
    // anterior - comparar o rival evita usar jogos/pares de outra jornada.
    function clashFedIdsFromHtml(html) {
        if (!html) return null;
        let values = [];
        try {
            const sel = String(html).match(/<select[^>]*id="federation-select"[^>]*>([\s\S]*?)<\/select>/i);
            if (sel) {
                values = (sel[1].match(/value="(\d+)"/g) || [])
                    .map(function(v) { return v.replace(/[^0-9]/g, ''); });
            }
        } catch(e) { values = []; }
        if (values.length < 2) {
            // Fallback: links .fed_link da tabela do Clash.
            const links = String(html).match(/<a[^>]*class="[^"]*fed_link[^"]*"[^>]*>/gi) || [];
            values = links.map(function(tag) { return (tag.match(/fid=(\d+)/) || [])[1]; }).filter(Boolean);
        }
        values = values.filter(function(v, i, a) { return v && a.indexOf(v) === i; });
        if (values.length < 2) return null;
        let ours = '';
        try { ours = String(getOurFedId() || '').trim(); } catch(e) { ours = ''; }
        const ourId = (ours && values.indexOf(ours) >= 0) ? ours : values[0];
        const rivalId = values.find(function(v) { return v !== ourId; }) || null;
        if (!ourId || !rivalId) return null;
        return { ourId: ourId, rivalId: rivalId };
    }

    function parseClashViewOurMembersFromNames(html) {
        // Na página do Clash com cid, challenges-list--challenge contém sempre
        // o membro adversário, e challenges--name contém o nosso membro.
        // Este parser extrai os nossos membros a partir dos divs challenges--name.
        const members = [];
        if (!html) return members;
        const badgeRe = /superuser-icon|fa-universal-access/i;
        const nameRe = /<div[^>]*class="[^"]*challenges--name[^"]*"[^>]*>([\s\S]*?)<\/div>/gi;
        let m;
        while ((m = nameRe.exec(html)) !== null) {
            const inner = m[1];
            const userMatch = inner.match(/<(?:span|a|b)[^>]*class="[^"]*username[^"]*"[^>]*>([\s\S]*?)<\/(?:span|a|b)>/i);
            let name = userMatch ? decodeManagerNameEntities_(userMatch[1].replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim() : '';
            if (!name) {
                name = decodeManagerNameEntities_(inner.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
            }
            if (!name) continue;
            const uidMatch = inner.match(/href="[^"]*p=profile(?:&amp;|&)uid=(\d+)[^"]*"/i);
            const uid = uidMatch ? uidMatch[1] : '';
            if (uid && members.find(x => x.uid === uid)) continue;
            if (!uid && members.find(x => x.name === name)) continue;
            const teamMatch = inner.match(/<a[^>]*class="team-name"[^>]*>([\s\S]*?)<\/a>/i);
            const team = teamMatch ? decodeManagerNameEntities_(teamMatch[1].replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim() : '';
            const usernameIdx = inner.indexOf('username');
            const isMain = usernameIdx >= 0 && badgeRe.test(inner.substring(0, usernameIdx));
            members.push({ uid: uid, name: name, team: team, isMain: isMain, played: false });
        }
        return members;
    }

    async function fetchClashMissingManagers(sport, nextRound, failureCtx) {
        const failure = failureCtx || null;
        const fail = (stage, reason) => {
            if (failure) {
                failure.stage = stage;
                failure.reason = String(reason || 'Falha desconhecida');
            }
            return null;
        };
        let ids = deriveClashFedIds(nextRound);
        let ourId = ids.ourId, rivalId = ids.rivalId, cid = ids.cid;
        // A vista do Clash SEM cid (?p=federations&sub=clash) já é o confronto
        // atual, que é o que este fluxo precisa: quem já jogou nesta jornada.
        // O cid só se aproveita quando já estamos na própria página do Clash
        // (deriveClashFedIds); pedi-lo ao calendário dava uma página ainda sem
        // a lista de desafios e um erro em vez de espera.
        let currentOurHtml = null;
        if (!rivalId && ourId) {
            // fora da página do Clash (ex.: ?p=federations): obter o clash ATUAL de sub=clash
            currentOurHtml = await fetchClashPageView(sport, ourId, null);
            if (currentOurHtml) {
                const rival = extractRivalFedId(ourId, currentOurHtml);
                if (rival) {
                    rivalId = rival;
                    if (!cid) {
                        const cidM = currentOurHtml.match(/sub=clash[&?]cid=(\d+)/);
                        if (cidM) cid = cidM[1];
                    }
                }
            }
        }
                console.log('ZOE AutoMsg: IDs deteção do Clash — ourId=' + ourId + ', rivalId=' + rivalId + (cid ? ', cid=' + cid : ''));
        if (!ourId || !rivalId) {
            console.warn('ZOE AutoMsg: sem IDs suficientes para detetar na página do Clash (ourId=' + ourId + ', rivalId=' + rivalId + ')');
            return fail('ids', 'IDs do Clash insuficientes (ourId=' + (ourId || '?') + ', rivalId=' + (rivalId || '?') + ')');
        }
        // Buscar os nossos membros da página da federação (?p=federations),
        // que contém a tabela #federation_clash_members_list com uid, nome, equipa, isMain.
        // Depois buscar o HTML do Clash para verificar quem já jogou (challenges--name).
        const fedUrl = 'https://www.managerzone.com/?p=federations&changesport=' + sport + '&_nocache=' + Date.now();
        const fedHtml = await new Promise((resolve) => {
            GM_xmlhttpRequest({
                method: 'GET', url: fedUrl, timeout: 15000,
                headers: { 'Referer': 'https://www.managerzone.com/?p=federations&changesport=' + sport },
                onload: (r) => resolve(r.responseText || ''),
                onerror: () => resolve(''), ontimeout: () => resolve('')
            });
        });
        let ourMembers = [];
        try {
            const titleMatch = fedHtml ? fedHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i) : null;
            console.log('ZOE AutoMsg: ?p=federations length=' + (fedHtml ? fedHtml.length : 0) + ' | hasTable=' + (fedHtml ? /id="federation_clash_members_list"/i.test(fedHtml) : false) + ' | data-user-id=' + (fedHtml ? (fedHtml.match(/data-user-id="/g) || []).length : 0) + ' | title=' + (titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim().slice(0, 120) : ''));
        } catch(e) {}
        // O HTML desta página traz o nome da nossa federação (#federation-select
        // / links fed_link e, em último recurso, o <title>): guardar em cache
        // para que o log do LD/AutoRun (fora da página do Clash) o tenha.
        if (fedHtml && fedHtml.length > 200) {
            const fedNameCached = (ourId ? extractFedNameFromHtml(fedHtml, ourId) : '') || extractFedNameFromTitle(fedHtml);
            if (fedNameCached) {
                saveCachedFedName(sport, fedNameCached);
                console.log('ZOE AutoMsg: nome da federação guardado =', fedNameCached);
            }
        }
        if (fedHtml && fedHtml.length > 200) {
            ourMembers = parseFederationMembersList(fedHtml);
            console.log('ZOE AutoMsg: membros da federação (?p=federations) = ' + ourMembers.length);
        } else {
            console.warn('ZOE AutoMsg: resposta vazia/curta de ?p=federations (' + (fedHtml ? fedHtml.length : 0) + ' bytes)');
        }
        // Se não encontrou membros na tabela da federação, fallback: extrair de challenges--name no Clash
        if (!ourMembers.length) {
            console.log('ZOE AutoMsg: fallback — a extrair membros de challenges--name no Clash...');
            let clashHtml = currentOurHtml;
            if (!clashHtml) {
                clashHtml = await fetchClashPageView(sport, ourId, cid);
            }
            if (clashHtml) {
                ourMembers = parseClashViewOurMembersFromNames(clashHtml);
                console.log('ZOE AutoMsg: membros via challenges--name = ' + ourMembers.length);
            }
        }
        if (!ourMembers.length) {
            console.warn('ZOE AutoMsg: nenhum membro encontrado | fedHtmlLen=' + (fedHtml ? fedHtml.length : 0) + ' | fedTable=' + (fedHtml ? /id="federation_clash_members_list"/i.test(fedHtml) : false) + ' | clashHtmlLen=' + (currentOurHtml ? currentOurHtml.length : 0));
            let fedSnippet = '';
            try { fedSnippet = (fedHtml || '').replace(/\s+/g, ' ').slice(0, 1000); } catch(e) {}
            console.warn('ZOE AutoMsg: snippet ?p=federations: ' + fedSnippet);
            return fail('members', 'Nenhum membro encontrado na federação/Clash (resposta federação: ' + (fedHtml ? fedHtml.length : 0) + ' bytes)');
        }
        // Buscar o HTML do Clash para verificar quem já jogou
        let clashHtml = currentOurHtml;
        if (!clashHtml) {
            clashHtml = await fetchClashPageView(sport, ourId, cid);
        }
        if (!clashHtml) {
            console.warn('ZOE AutoMsg: não foi possível carregar a página do Clash');
            return fail('clash-page', 'Não foi possível carregar a página do Clash');
        }
        const playedCounts = parseClashViewPlayedCounts(clashHtml);
        // A página obtida sem cid pode ainda ser a da jornada anterior (o
        // confronto novo só abre perto do início). Comparar o rival da página
        // com o rival do calendário impede que o lembrete e o aviso ao próprio
        // usem jogos, pares e nomes de outra jornada.
        let clashPageRivalId = '';
        try {
            const pageIds = clashFedIdsFromHtml(clashHtml);
            clashPageRivalId = pageIds && pageIds.rivalId ? String(pageIds.rivalId) : '';
        } catch(e) { clashPageRivalId = ''; }
        const expectedRivalId = (nextRound && nextRound.rivalId) ? String(nextRound.rivalId) : '';
        const clashRoundMismatch = !!(expectedRivalId && clashPageRivalId && expectedRivalId !== clashPageRivalId);
        console.log('ZOE AutoMsg: rival da página do Clash = ' + (clashPageRivalId || '?') +
            ' | rival da jornada = ' + (expectedRivalId || '?') +
            (clashRoundMismatch ? ' | página de outra jornada' : ' | OK'));
        console.log('ZOE AutoMsg: membros →', ourMembers.map(m => m.name + ' (' + m.team + ')' + (m.isMain ? ' [MAIN]' : '')));
        console.log('ZOE AutoMsg: contagens challenges--name →', playedCounts);
        // O desafio adicional dos membros principais é OPCIONAL na página do
        // Clash ("podem desafiar um oponente adicional"). O lembrete só deve
        // incluir quem ainda não jogou nenhum desafio; usar 2 como mínimo fazia
        // um membro principal com 1 desafio aparecer indevidamente na modal e o
        // total não batia com a página do Clash.
        const AUTOMSG_MAIN_REQUIRES_TWO = false;
        for (const m of ourMembers) {
            const needed = (m.isMain && AUTOMSG_MAIN_REQUIRES_TWO) ? 2 : 1;
            const key = normalizeManagerName_(m.name);
            m.playedCount = playedCounts[key] || 0;
            m.needed = needed;
            m.played = m.playedCount >= needed;
        }
        // Uma contagem que não corresponde a nenhum membro costuma indicar nomes
        // com formatação diferente entre a página da federação e a do Clash;
        // fica no log para diagnóstico em vez de esconder o problema.
        try {
            const memberKeys = new Set(ourMembers.map(m => normalizeManagerName_(m.name)));
            const unmatched = Object.keys(playedCounts).filter(k => !memberKeys.has(k));
            if (unmatched.length) {
                console.warn('ZOE AutoMsg: contagens sem membro correspondente →', unmatched);
            }
        } catch(e) {}
        console.log('ZOE AutoMsg: verificação →', ourMembers.map(m =>
            m.name + ' [' + (m.isMain ? 'MAIN' : 'normal') + ' ' + m.playedCount + '/' + m.needed + ' ' + (m.played ? 'OK' : 'EM FALTA') + ']'
        ).join(' | '));
        const missing = ourMembers.filter(m => !m.played);
        console.log('ZOE AutoMsg: membros = ' + ourMembers.length + ', em falta = ' + missing.length, missing.map(m => m.name + '#' + m.uid + (m.isMain ? ' [MAIN ' + m.playedCount + '/' + m.needed + ']' : '')));
        // clashHtml vai no resultado: quem chama aproveita a mesma página (já
        // pedida) para saber que equipa adversária cada membro defronta.
        return {
            all: ourMembers,
            missing: missing,
            clashHtml: clashHtml,
            clashPageRivalId: clashPageRivalId,
            expectedRivalId: expectedRivalId,
            clashRoundMismatch: clashRoundMismatch
        };
    }

    // --- Deteção de managers para o Chat (mensagens por manager) ---

    function parseFederationMembersList(html) {
        const members = [];
        if (!html) return members;
        const tableRe = /<table[^>]*id="federation_clash_members_list"[^>]*>([\s\S]*?)<\/table>/i;
        const tm = html.match(tableRe);
        if (!tm) {
            console.warn('ZOE AutoMsg: parseFederationMembersList — tabela #federation_clash_members_list não encontrada');
            return members;
        }
        const trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
        let rm;
        let rowCount = 0, skippedNoUid = 0, skippedNoName = 0, skippedDup = 0;
        while ((rm = trRe.exec(tm[1])) !== null) {
            rowCount++;
            const row = rm[1];
            const uidMatch = row.match(/data-user-id="(\d+)"/);
            if (!uidMatch) { skippedNoUid++; continue; }
            const nameMatch = row.match(/<a[^>]*href="[^"]*p=profile[^"]*uid=\d+[^"]*"[^>]*>([\s\S]*?)<\/a>/i);
            const name = nameMatch ? decodeManagerNameEntities_(nameMatch[1].replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim() : '';
            if (!name) { skippedNoName++; continue; }
            if (members.find(x => x.uid === uidMatch[1])) { skippedDup++; continue; }
            // O ícone de Membro Principal pode aparecer antes do link do avatar
            // ou antes do link do nome. Como cada <tr> representa um único membro,
            // basta procurar o ícone em toda a linha (evita falsos negativos que
            // faziam um membro principal ser tratado como membro normal).
            const isMain = /superuser-icon|fa-universal-access/i.test(row);
            const teamMatch = row.match(/<a[^>]*class="team-name"[^>]*>([\s\S]*?)<\/a>/i);
            const team = teamMatch ? decodeManagerNameEntities_(teamMatch[1].replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim() : '';
            members.push({ uid: uidMatch[1], name: name, team: team, isMain: isMain, played: false });
        }
        if (rowCount && !members.length) {
            console.warn('ZOE AutoMsg: parseFederationMembersList — rows=' + rowCount + ' | semUid=' + skippedNoUid + ' | semNome=' + skippedNoName + ' | duplicados=' + skippedDup);
        }
        return members;
    }

    async function fetchChatTargetManagers(sport, nextRound) {
        // deteção idêntica à Auto-Mensagem: ?p=federations&sub=clash (sem &prev=)
        // com a nossa federação e a rival; se nenhuma equipa for detetada,
        // fallback para ?p=federations e a tabela #federation_clash_members_list
        const t0 = Date.now();
        console.log('ZOE Chat: fetchChatTargetManagers START | sport=' + sport + ' | nextRound=' + (nextRound ? nextRound.round : 'null') + ' | visibility=' + document.visibilityState);
        let members = null;
        try {
            const tc = Date.now();
            const clash = await fetchClashMissingManagers(sport, nextRound);
            console.log('ZOE Chat: fetchClashMissingManagers em ' + (Date.now() - tc) + 'ms → all=' + (clash && clash.all ? clash.all.length : 0) + ' | missing=' + (clash && clash.missing ? clash.missing.length : 0) + (clash && clash.all ? ' | ' + JSON.stringify(clash.all.slice(0, 20).map(m => ({ uid: m.uid, name: m.name, team: m.team, isMain: !!m.isMain, played: !!m.played }))) : ''));
            if (clash && clash.all && clash.all.length) {
                members = clash.all;
                console.log('ZOE Chat: managers detetados via sub=clash = ' + members.length);
            } else {
                console.log('ZOE Chat: sub=clash não devolveu membros (all=' + (clash && clash.all ? clash.all.length : 0) + ', missing=' + (clash && clash.missing ? clash.missing.length : 0) + ')');
            }
        } catch(e) {
            console.warn('ZOE Chat: erro na deteção via sub=clash: ' + (e && e.stack ? e.stack : e));
        }
        if (!members || !members.length) {
            console.log('ZOE Chat: nenhuma equipa detetada em sub=clash, fallback para ?p=federations...');
            const url = 'https://www.managerzone.com/?p=federations&changesport=' + sport + '&_nocache=' + Date.now();
            console.log('ZOE Chat: fallback GET ' + url);
            const html = await new Promise((resolve) => {
                GM_xmlhttpRequest({
                    method: 'GET', url,
                    timeout: 15000,
                    headers: { 'Referer': 'https://www.managerzone.com/?p=federations&changesport=' + sport },
                    onload: (r) => resolve(r.responseText || ''),
                    onerror: () => resolve(''), ontimeout: () => resolve('')
                });
            });
            console.log('ZOE Chat: fallback resposta length=' + (html ? html.length : 0));
            if (!html || html.length < 200) {
                console.warn('ZOE Chat: resposta vazia/curta de ?p=federations (' + (html ? html.length : 0) + ' bytes)');
                return null;
            }
            let tableInfo = 'sem tabela';
            try {
                const hasTable = /id="federation_clash_members_list"/i.test(html);
                const uidCount = (html.match(/data-user-id="/g) || []).length;
                const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
                tableInfo = 'hasTable=' + hasTable + ' | data-user-id=' + uidCount + ' | title=' + (titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim().slice(0, 100) : '');
            } catch(e) {}
            const fedNameTitleChat = extractFedNameFromTitle(html);
            if (fedNameTitleChat) saveCachedFedName(sport, fedNameTitleChat);
            members = parseFederationMembersList(html);
            console.log('ZOE Chat: managers detetados via ?p=federations = ' + members.length + ' | ' + tableInfo + ' | ' + JSON.stringify(members.slice(0, 20).map(m => ({ uid: m.uid, name: m.name, team: m.team, isMain: !!m.isMain }))));
            if (!members.length) {
                let snippet = '';
                try { snippet = html.replace(/\s+/g, ' ').slice(0, 800); } catch(e) {}
                console.warn('ZOE Chat: fallback sem membros | snippet=' + snippet);
                return null;
            }
        }
        console.log('ZOE Chat: fetchChatTargetManagers FIM em ' + (Date.now() - t0) + 'ms | total=' + members.length);
        return members;
    }

    // Pool de iframes de mensagens: permite enviar até ZOE_MSG_FRAME_POOL_SIZE
    // mensagens em paralelo (uma por iframe/worker). Cada worker pede um iframe
    // emprestado, usa-o e devolve-o no fim; o iframe nunca é partilhado por dois
    // envios ao mesmo tempo.
    // 8 (era 5): com 15 managers são 2 ondas em vez de 3. Medido nos logs de
    // 24/11/2026 (15 managers, 0 falhas): envio em 28,9s com 8 e 39,7s com 5;
    // cada manager demora ~14,0s a 8 e ~12,6s a 5 (o perfil do iframe, 5-7s,
    // domina). O custo de 8 é só latência individual, por isso fica 8.
    //
    // CRITÉRIO PARA DESCER PARA 5 (na mesma jornada):
    //   - aparecer "PERFIL ERRADO" ou "LINHA SEM CONFIRMAÇÃO"; ou
    //   - 2 ou mais perfis acima de 10s (no log1 houve só 1, de 16,4s).
    // Até 24/11/2026 nunca houve falhas: 15/15 em todas as execuções, 0 timeouts.
    const ZOE_MSG_FRAME_POOL_SIZE = 5;
    const zoeMsgFramePool = {
        list: [],
        busy: new Set(),
        waiters: []
    };
    function createMsgFrame_(slot) {
        const f = document.createElement('iframe');
        f.id = 'zoe-amsg-frame-' + slot;
        f.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:1200px;height:800px;border:none;';
        document.body.appendChild(f);
        f.addEventListener('load', function() { hookFrameDiagnostics(f); });
        console.log('ZOE AutoMsg: iframe de mensagens #' + slot + ' criado | id=' + f.id);
        return f;
    }
    function acquireMsgFrame() {
        return new Promise(resolve => {
            const list = zoeMsgFramePool.list;
            for (let i = 0; i < list.length; i++) {
                let f = list[i];
                if (!f) continue;
                if (!document.body || !document.body.contains(f)) {
                    // O iframe foi removido do DOM (ex.: navegação in-page). Recria-o
                    // no mesmo slot para não bloquear a fila.
                    if (zoeMsgFramePool.busy.has(f)) continue;
                    f = createMsgFrame_(i);
                    list[i] = f;
                    zoeMsgFramePool.busy.add(f);
                    resolve(f);
                    return;
                }
                if (!zoeMsgFramePool.busy.has(f)) {
                    zoeMsgFramePool.busy.add(f);
                    resolve(f);
                    return;
                }
            }
            if (list.length < ZOE_MSG_FRAME_POOL_SIZE) {
                const f = createMsgFrame_(list.length);
                list.push(f);
                zoeMsgFramePool.busy.add(f);
                resolve(f);
                return;
            }
            zoeMsgFramePool.waiters.push(resolve);
        });
    }
    function releaseMsgFrame(frame) {
        if (!frame) return;
        zoeMsgFramePool.busy.delete(frame);
        const next = zoeMsgFramePool.waiters.shift();
        if (typeof next === 'function') {
            zoeMsgFramePool.busy.add(frame);
            try { next(frame); } catch(e) { console.warn('ZOE AutoMsg: erro ao entregar iframe a waiter: ' + (e && e.message ? e.message : e)); }
        }
    }
    function hookFrameDiagnostics(frame) {
        try {
            const w = frame.contentWindow;
            const d = frame.contentDocument;
            if (!w || !d) return;
            if (d.__zoeFrameDiagHooked) return;
            d.__zoeFrameDiagHooked = true;
            try {
                w.addEventListener('error', function(ev) {
                    try {
                        const target = ev && ev.target;
                        const src = target && (target.src || target.href) ? ' | target=' + String(target.src || target.href).slice(0, 180) : '';
                        const stack = ev && ev.error && ev.error.stack ? ' | stack=' + String(ev.error.stack).slice(0, 1200) : '';
                        const loc = ev && ev.filename ? ' | ' + ev.filename + ':' + ev.lineno + ':' + ev.colno : '';
                        console.error('ZOE Frame JS error: ' + (ev && ev.message ? ev.message : 'resource error') + loc + src + stack);
                    } catch(e) {}
                }, true);
            } catch(e) {}
            try {
                w.addEventListener('unhandledrejection', function(ev) {
                    try {
                        const r = ev && ev.reason;
                        const text = r && r.stack ? r.stack : (r && r.message ? r.message : zoeFormatLogArg(r));
                        console.error('ZOE Frame unhandledrejection: ' + String(text).slice(0, 1200));
                    } catch(e) {}
                });
            } catch(e) {}
            ['error', 'warn'].forEach(function(level) {
                try {
                    const orig = w.console && w.console[level];
                    if (typeof orig !== 'function' || orig.__zoeFrameWrapped) return;
                    const wrapped = function() {
                        try {
                            const msg = Array.prototype.slice.call(arguments).map(zoeFormatLogArg).join(' ');
                            console[level]('ZOE Frame console.' + level + ': ' + msg);
                        } catch(e) {}
                        return orig.apply(w.console, arguments);
                    };
                    wrapped.__zoeFrameWrapped = true;
                    w.console[level] = wrapped;
                } catch(e) {}
            });
            console.log('ZOE Chat: hooks de diagnóstico do iframe instalados | url=' + String((w.location && w.location.href) || '').slice(0, 160));
        } catch(e) {
            console.warn('ZOE Chat: falha ao instalar hooks do iframe: ' + (e && e.message ? e.message : e));
        }
    }
    function loadInFrame(frame, url) {
        return new Promise(resolve => {
            const t0 = Date.now();
            let done = false;
            const finish = (reason) => {
                if (done) return;
                done = true;
                hookFrameDiagnostics(frame);
                console.log('ZOE Chat: loadInFrame ' + reason + ' em ' + (Date.now() - t0) + 'ms | url=' + String(url).slice(0, 160) + ' | ' + zoeChatFrameState(frame, null));
                resolve();
            };
            frame.onload = () => finish('onload');
            try { frame.src = url; } catch(e) { finish('erro ao definir src: ' + (e && e.message ? e.message : e)); return; }
            setTimeout(() => { if (!done) finish('TIMEOUT 45s'); }, 45000);
        });
    }
    function waitForInFrame(frame, fn, timeout, interval) {
        return new Promise(resolve => {
            const start = Date.now();
            const tick = () => {
                let val = null;
                try { val = fn(frame); } catch(e) { val = null; }
                if (val) { resolve(val); return; }
                if (Date.now() - start > timeout) { resolve(null); return; }
                setTimeout(tick, interval || 300);
            };
            tick();
        });
    }
    function clickInFrame(frame, el) {
        try {
            const evt = frame.contentDocument.createEvent('MouseEvents');
            evt.initMouseEvent('click', true, true, frame.contentWindow, 0, 0, 0, 0, 0, false, false, false, false, 0, null);
            el.dispatchEvent(evt);
            return true;
        } catch(e) {
            try { el.click(); return true; } catch(e2) {
                console.warn('ZOE clickInFrame: falha no clique:', e2 && e2.message ? e2.message : e2);
                return false;
            }
        }
    }

    function zoeChatFrameState(frame, uid) {
        const out = {};
        try {
            const w = frame.contentWindow;
            const d = frame.contentDocument;
            out.iframe = {
                id: frame.id || '',
                src: String(frame.src || '').slice(0, 180),
                readyState: d ? d.readyState : null,
                url: '',
                title: d ? String(d.title || '').slice(0, 100) : '',
                bodyLen: d && d.body ? d.body.innerHTML.length : 0
            };
            try { out.iframe.url = w && w.location ? String(w.location.href).slice(0, 180) : ''; }
            catch(e) { out.iframe.url = 'cross-origin'; }
            out.page = {
                visibility: document.visibilityState,
                topFrames: document.querySelectorAll('iframe').length,
                active: document.activeElement ? (document.activeElement.tagName + (document.activeElement.id ? '#' + document.activeElement.id : '')) : null
            };
            if (d) {
                let loginText = null;
                try {
                    const trs = d.querySelectorAll('table tr');
                    for (const tr of trs) {
                        const cells = tr.querySelectorAll('td, th');
                        if (cells.length >= 2 && /^login:?$/i.test(String(cells[0].textContent || '').trim())) {
                            loginText = String(cells[1].textContent || '').trim().slice(0, 60);
                            break;
                        }
                    }
                } catch(e) {}
                out.dom = {
                    loginInputs: d.querySelectorAll('input[type="password"], input[name="login"], input[name="username"]').length,
                    loginText: loginText,
                    messengerLinks: d.querySelectorAll('a.messenger-link').length,
                    wrapper: !!d.getElementById('messenger-dialog-wrapper'),
                    dialogs: d.querySelectorAll('.messenger-dialog').length,
                    dialogIds: Array.prototype.slice.call(d.querySelectorAll('.messenger-dialog'), 0, 5).map(function(x) { return x.id + (x.classList.contains('minimized') ? ':min' : ''); }),
                    inputs: Array.prototype.slice.call(d.querySelectorAll('[id^="message-input-"]'), 0, 5).map(function(x) { return x.id + (x.getClientRects().length ? ':vis' : ':hid'); }),
                    sendButtons: d.querySelectorAll('.messenger-send-button').length,
                    youRows: d.querySelectorAll('.messenger-row.you').length
                };
                if (uid) {
                    const dlg = d.getElementById('messenger-dialog-' + uid);
                    const inp = d.getElementById('message-input-' + uid);
                    const btn = dlg ? dlg.querySelector('.messenger-send-button') : null;
                    out.target = {
                        dialog: !!dlg,
                        dialogClass: dlg ? String(dlg.className || '') : null,
                        dialogVisible: !!(dlg && dlg.getClientRects().length),
                        minimized: !!(dlg && dlg.classList.contains('minimized')),
                        blocked: !!(dlg && dlg.classList.contains('blocked')),
                        input: !!inp,
                        inputVisible: !!(inp && inp.getClientRects().length),
                        inputLen: inp ? String(inp.innerText || inp.textContent || '').length : null,
                        inputText: inp ? String(inp.innerText || inp.textContent || '').replace(/\s+/g, ' ').slice(0, 80) : null,
                        btn: !!btn,
                        btnClass: btn ? String(btn.className || '') : null,
                        btnDisabled: btn ? (btn.disabled === true || btn.getAttribute('disabled') !== null) : null,
                        rowsYou: dlg ? dlg.querySelectorAll('.messenger-row.you').length : null,
                        rowsAll: dlg ? dlg.querySelectorAll('.messenger-row').length : null
                    };
                }
                const m = w && w.mz && w.mz.messenger;
                out.mz = {
                    hasMz: !!(w && w.mz),
                    hasMessenger: !!m,
                    messengerType: m ? typeof m : null,
                    keys: m && typeof m === 'object' ? Object.keys(m).slice(0, 15) : null,
                    eventsBound: m ? !!m.eventsBound : null,
                    hasDialog: !!(m && typeof m.dialog === 'function')
                };
            }
        } catch(e) {
            out.error = e && e.message ? e.message : String(e);
        }
        try {
            const s = JSON.stringify(out);
            return s.length > 2400 ? s.slice(0, 2400) + '…' : s;
        } catch(e) { return '{"error":"state stringify"}'; }
    }

    async function waitForInFrameLogged(frame, fn, timeout, interval, label, uid) {
        const start = Date.now();
        let ticks = 0;
        let lastErr = '';
        let lastProgress = 0;
        const val = await waitForInFrame(frame, (f) => {
            ticks++;
            try {
                const v = fn(f);
                if (v) return v;
            } catch(e) {
                lastErr = e && e.message ? e.message : String(e);
            }
            const elapsed = Date.now() - start;
            if (timeout >= 15000 && elapsed - lastProgress >= 8000) {
                lastProgress = elapsed;
                console.log('ZOE Chat: ' + label + ' — ainda à espera (' + Math.round(elapsed / 1000) + 's/' + Math.round(timeout / 1000) + 's) | ' + zoeChatFrameState(frame, uid));
            }
            return null;
        }, timeout, interval);
        const elapsed = Date.now() - start;
        if (val) {
            console.log('ZOE Chat: ' + label + ' — OK em ' + elapsed + 'ms (' + ticks + ' tentativas)');
        } else {
            console.warn('ZOE Chat: ' + label + ' — TIMEOUT em ' + elapsed + 'ms (' + ticks + ' tentativas)' + (lastErr ? ' | último erro: ' + lastErr : '') + ' | ' + zoeChatFrameState(frame, uid));
        }
        return val;
    }

    // Nome curto de um recurso, para o log não ficar com URLs gigantes.
    function zoeNetShortName(entry) {
        try {
            let s = String((entry && entry.name) || '').replace(/^https?:\/\/[^/]+/, '');
            const q = s.indexOf('?');
            if (q >= 0) {
                const keep = s.slice(q + 1).split('&').filter(p => /^(p|uid|action|page|type|id)=/i.test(p)).slice(0, 3);
                s = s.slice(0, q) + (keep.length ? '?' + keep.join('&') : '');
            }
            return s.length > 70 ? s.slice(0, 70) + '…' : s;
        } catch(e) { return '?'; }
    }

    // Lê as métricas que o próprio browser recolheu para o iframe (Navigation e
    // Resource Timing) e diz de que lado vem a lentidão:
    //   rede-lenta  -> DNS/ligação/TLS caros ou pouca largura de banda (internet do utilizador)
    //   MZ-endpoint -> um pedido ao managerzone demorou com a rede boa (servidor do MZ)
    //   MZ-TTFB     -> o servidor do MZ demora a começar a responder (servidor do MZ)
    //   browser-js  -> a página chegou depressa mas o JS/rendering demorou (PC/navegador)
    function zoeNetStats(frame, fromMs, toMs) {
        const out = { verdict: 'desconhecido', line: '', loadAt: 0 };
        try {
            const w = frame && frame.contentWindow;
            const perf = w && w.performance;
            if (!perf) return out;
            const R = (v) => Math.max(0, Math.round(v || 0));
            const end = toMs || Date.now();
            const nav = perf.getEntriesByType ? perf.getEntriesByType('navigation')[0] : null;
            const t = perf.timing;
            let origin = 0, dns = 0, conn = 0, tls = 0, ttfb = -1, dl = 0, bytes = 0, loadAt = 0;
            if (nav) {
                origin = perf.timeOrigin || 0;
                dns = R(nav.domainLookupEnd - nav.domainLookupStart);
                conn = R(nav.connectEnd - nav.connectStart);
                tls = nav.secureConnectionStart > 0 ? R(nav.connectEnd - nav.secureConnectionStart) : 0;
                ttfb = nav.requestStart > 0 ? R(nav.responseStart - nav.requestStart) : -1;
                dl = R(nav.responseEnd - nav.responseStart);
                bytes = nav.transferSize || nav.encodedBodySize || 0;
                if (nav.loadEventEnd > 0 && origin) loadAt = origin + Math.round(nav.loadEventEnd);
            } else if (t && t.navigationStart) {
                origin = t.navigationStart;
                dns = R(t.domainLookupEnd - t.domainLookupStart);
                conn = R(t.connectEnd - t.connectStart);
                tls = t.secureConnectionStart > 0 ? R(t.connectEnd - t.secureConnectionStart) : 0;
                ttfb = t.requestStart > 0 ? R(t.responseStart - t.requestStart) : -1;
                dl = R(t.responseEnd - t.responseStart);
                loadAt = t.loadEventEnd > 0 ? t.loadEventEnd : 0;
            } else {
                return out;
            }
            const slow = [];
            try {
                const res = perf.getEntriesByType ? perf.getEntriesByType('resource') : [];
                const win0 = (fromMs || 0) - 500;
                for (const e of res) {
                    const at = origin + e.startTime;
                    if (at < win0 || at > end) continue;
                    if (e.duration < 700) continue;
                    slow.push(e);
                }
                slow.sort((a, b) => b.duration - a.duration);
            } catch(e) {}
            const kbps = (dl > 0 && bytes > 0) ? Math.round((bytes / 1024) / (dl / 1000)) : 0;
            const connCost = dns + conn + tls;
            const depoisLoad = loadAt > 0 ? Math.round(end - loadAt) : -1;
            const top = slow.length ? slow[0] : null;
            let verdict = 'ok';
            if (connCost > 1500 || (kbps > 0 && kbps < 60)) verdict = 'rede-lenta';
            else if (top && top.duration > 3000) verdict = 'MZ-endpoint';
            else if (ttfb > 2000) verdict = 'MZ-TTFB';
            else if (depoisLoad > 6000) verdict = 'browser-js';
            const parts = ['ttfb=' + (ttfb >= 0 ? ttfb + 'ms' : 'cache'), 'dl=' + dl + 'ms', 'conn=' + connCost + 'ms'];
            if (bytes) parts.push('body=' + Math.round(bytes / 1024) + 'KB' + (kbps ? '~' + kbps + 'KB/s' : ''));
            if (depoisLoad >= 0) parts.push('depoisDoLoad=' + depoisLoad + 'ms');
            if (top) parts.push('maisLento=' + zoeNetShortName(top) + ' ' + Math.round(top.duration) + 'ms(' + (top.initiatorType || '?') + ')');
            out.verdict = verdict;
            out.loadAt = loadAt;
            out.line = parts.join(' ');
            return out;
        } catch(e) {
            return out;
        }
    }

    // Ambiente do utilizador (uma linha por run): tipo de ligação e latência que
    // o browser estima, núcleos e memória. Ajuda a separar "MZ lento" de
    // "internet/PC do utilizador".
    function zoeEnvInfo() {
        const out = [];
        try {
            const c = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
            if (c) {
                if (c.effectiveType) out.push('tipo=' + c.effectiveType);
                if (typeof c.downlink === 'number' && c.downlink > 0) out.push('downlink=' + c.downlink + 'Mbps');
                if (typeof c.rtt === 'number' && c.rtt > 0) out.push('rtt=' + c.rtt + 'ms');
            }
            if (navigator.hardwareConcurrency) out.push('cores=' + navigator.hardwareConcurrency);
            if (navigator.deviceMemory) out.push('mem=' + navigator.deviceMemory + 'GB');
            out.push('separadorVisivel=' + (typeof document !== 'undefined' && document.visibilityState === 'visible'));
        } catch(e) { out.push('envError=' + (e && e.message ? e.message : e)); }
        return out.length ? out.join(' ') : 'sem dados';
    }

    // Resumo compacto das fases de um envio (perfil → login → link → messenger →
    // caixa → linhas → fecho). Aparece numa linha do log e no diagnóstico que
    // segue para o Sheets, para se ver em que passo o MZ atrasou ou falhou.
    function formatMsgTrace(trace) {
        if (!trace) return 'fases: (sem dados)';
        const p = trace.phases || {};
        const order = ['perfil', 'login', 'link', 'messenger', 'caixa', 'linhas', 'fecho'];
        const parts = [];
        for (const k of order) {
            if (typeof p[k] === 'number') parts.push(k + '=' + p[k] + 'ms');
        }
        if (trace.lines) parts.push('linhas=' + trace.lines);
        if (typeof trace.closed === 'boolean') parts.push('painelFechado=' + trace.closed);
        if (typeof trace.total === 'number') parts.push('total=' + trace.total + 'ms');
        if (trace.frame) parts.push('frame=' + trace.frame);
        if (trace.failStage) parts.push('falhouEm=' + trace.failStage);
        if (trace.rede) parts.push('rede: ' + trace.rede);
        if (trace.redeVeredicto) parts.push('causa=' + trace.redeVeredicto);
        return 'fases: ' + (parts.length ? parts.join(' | ') : '(sem dados)');
    }

    async function sendPrivateMessage(sport, receiverName, receiverUid, body, debugCtx) {
        const frame = await acquireMsgFrame();
        try {
            return await sendPrivateMessageOnFrame(frame, sport, receiverName, receiverUid, body, debugCtx);
        } finally {
            releaseMsgFrame(frame);
        }
    }

    // Uma tentativa extra apenas para falhas que acontecem ANTES de qualquer
    // linha ser enviada (perfil, link, messenger, input, send-button). Falhas de
    // "confirmation" não são repetidas, para não duplicar mensagens já aceites
    // pelo ManagerZone.
    async function sendPrivateMessageWithRetry(sport, receiverName, receiverUid, body, debugCtx) {
        const ctx = debugCtx || {};
        if (!ctx.failure) ctx.failure = {};
        const ok = await sendPrivateMessage(sport, receiverName, receiverUid, body, ctx);
        if (ok) return true;
        const stage = ctx.failure.stage || '';
        if (stage === 'confirmation') return false;
        const waitMs = 1200 + Math.floor(Math.random() * 800);
        console.warn('ZOE AutoMsg: retry seguro para ' + receiverName + ' (uid ' + receiverUid + ') | falha em "' + stage + '" | ' + (ctx.failure.reason || '') + ' | espera=' + waitMs + 'ms');
        await new Promise(r => setTimeout(r, waitMs));
        const ctx2 = { runId: ctx.runId, index: ctx.index, total: ctx.total, failure: {}, trace: ctx.trace };
        const ok2 = await sendPrivateMessage(sport, receiverName, receiverUid, body, ctx2);
        if (!ok2 && ctx2.failure && ctx2.failure.stage) {
            ctx.failure.stage = ctx2.failure.stage;
            ctx.failure.reason = ctx2.failure.reason;
        }
        return ok2;
    }
    async function closeMessengerDialog(frame, uid, tag) {
        const t0 = Date.now();
        const getDoc = () => { try { return frame.contentDocument; } catch(e) { return null; } };
        // O painel conta como fechado quando sai do DOM, perde área visível
        // (display:none / fim da animação de fecho) ou fica minimizado.
        const isDialogGone = () => {
            try {
                const doc = getDoc();
                if (!doc) return true;
                const dlgNow = doc.getElementById('messenger-dialog-' + uid);
                if (!dlgNow) return true;
                if (dlgNow.getClientRects().length === 0) return true;
                if (dlgNow.classList.contains('minimized')) return true;
                return false;
            } catch(e) { return true; }
        };
        try {
            const d = getDoc();
            const dlg = d ? d.getElementById('messenger-dialog-' + uid) : null;
            if (!dlg) {
                console.log(tag, 'closeMessengerDialog: diálogo já não existe | uid=' + uid);
                return true;
            }
            // 1) X nativo do painel (o handler do ManagerZone fecha e anima).
            // O href leva ao perfil, por isso a navegação é cancelada — sem
            // stopPropagation, para o handler do MZ poder correr.
            const closeLink = dlg.querySelector('.messenger-dialog-header a.dialog-close') || dlg.querySelector('a.dialog-close');
            if (closeLink) {
                const preventNav = function(ev) { try { ev.preventDefault(); } catch(e) {} };
                closeLink.addEventListener('click', preventNav, true);
                try {
                    const evt = d.createEvent('MouseEvents');
                    evt.initMouseEvent('click', true, true, frame.contentWindow, 0, 0, 0, 0, 0, false, false, false, false, 0, null);
                    closeLink.dispatchEvent(evt);
                } catch(e) {
                    console.warn(tag, 'closeMessengerDialog: dispatchEvent falhou, a tentar .click() | uid=' + uid + ' | ' + (e && e.message ? e.message : e));
                    try { closeLink.click(); } catch(e2) {}
                }
                try { closeLink.removeEventListener('click', preventNav, true); } catch(e) {}
                console.log(tag, 'closeMessengerDialog: clique .dialog-close | uid=' + uid + ' | href=' + String(closeLink.getAttribute('href') || '').slice(0, 80));
            } else {
                console.warn(tag, 'closeMessengerDialog: link .dialog-close não encontrado | uid=' + uid + ' | ' + zoeChatFrameState(frame, uid));
            }
            // Espera curta: se o handler do MZ existir, fecha num instante.
            let gone = !!(await waitForInFrame(frame, () => isDialogGone() ? true : null, 1500, 100));
            if (!gone) {
                // 2) API do messenger, se este bundle a expuser.
                try {
                    const w = frame.contentWindow;
                    const m = w && w.mz && w.mz.messenger;
                    if (m && typeof m.close === 'function') {
                        m.close(uid);
                        console.log(tag, 'closeMessengerDialog: fallback mz.messenger.close(' + uid + ')');
                    } else if (m && typeof m.closeDialog === 'function') {
                        m.closeDialog(uid);
                        console.log(tag, 'closeMessengerDialog: fallback mz.messenger.closeDialog(' + uid + ')');
                    }
                } catch(e) {
                    console.warn(tag, 'closeMessengerDialog: fallback API falhou | uid=' + uid + ' | ' + (e && e.message ? e.message : e));
                }
                gone = !!(await waitForInFrame(frame, () => isDialogGone() ? true : null, 700, 100));
            }
            if (!gone) {
                // 3) Último recurso: retirar o painel do DOM deste iframe. O
                // iframe é sempre recarregado para o manager seguinte, por isso
                // não fica estado preso nem se perde nada da conversa enviada.
                try {
                    const doc = getDoc();
                    const node = doc && doc.getElementById('messenger-dialog-' + uid);
                    if (node && node.parentNode) {
                        node.parentNode.removeChild(node);
                        gone = true;
                        console.warn(tag, 'closeMessengerDialog: diálogo removido do DOM do iframe | uid=' + uid);
                    }
                } catch(e) {}
            }
            if (gone) {
                console.log(tag, 'closeMessengerDialog: fechado em ' + (Date.now() - t0) + 'ms | uid=' + uid);
            } else {
                console.warn(tag, 'closeMessengerDialog: diálogo continua aberto após ' + (Date.now() - t0) + 'ms | uid=' + uid + ' | ' + zoeChatFrameState(frame, uid));
            }
            return !!gone;
        } catch(e) {
            console.warn(tag, 'closeMessengerDialog: erro | uid=' + uid + ' | ' + (e && e.message ? e.message : e));
            return false;
        }
    }

    // Fecha qualquer painel de conversa que tenha ficado aberto no fim do lote.
    // O painel minimizado (a doca do ManagerZone) contava como fechado, por isso
    // podia ficar visível depois do envio. Aqui percorrem-se os iframes do
    // script e a página principal e retira-se mesmo o painel de cada uid.
    async function closeLeftoverMessengerDialogs(uids, tag) {
        const list = Array.from(new Set((uids || []).map(function(u) { return String(u || '').trim(); }).filter(Boolean)));
        if (list.length === 0) return 0;
        let frames = [];
        try { frames = Array.from(document.querySelectorAll('iframe[id^="zoe-amsg-frame"]')); } catch(e) { frames = []; }
        let cleaned = 0;
        for (const uid of list) {
            for (const frame of frames) {
                let doc = null;
                try { doc = frame.contentDocument; } catch(e) { doc = null; }
                if (!doc) continue;
                let dlg = null;
                try { dlg = doc.getElementById('messenger-dialog-' + uid); } catch(e) { dlg = null; }
                if (!dlg) continue;
                try { await closeMessengerDialog(frame, uid, tag); } catch(e) {}
                try {
                    const again = doc.getElementById('messenger-dialog-' + uid);
                    if (again && again.parentNode) {
                        again.parentNode.removeChild(again);
                        cleaned++;
                        console.warn(tag, 'painel restante removido do iframe | uid=' + uid);
                    }
                } catch(e) {}
            }
            try {
                const dlg = document.getElementById('messenger-dialog-' + uid);
                if (dlg) {
                    const closeLink = dlg.querySelector('a.dialog-close');
                    if (closeLink) { try { closeLink.click(); } catch(e) {} }
                    if (dlg.parentNode) { dlg.parentNode.removeChild(dlg); cleaned++; }
                    console.warn(tag, 'painel restante removido da página | uid=' + uid);
                }
            } catch(e) {}
        }
        console.log(tag, 'limpeza de painéis: ' + cleaned + ' removido(s) | uids=' + list.length);
        return cleaned;
    }

    async function sendPrivateMessageOnFrame(frame, sport, receiverName, receiverUid, body, debugCtx) {
        const dbg = debugCtx || {};
        const failure = dbg.failure || null;
        const tag = 'ZOE AutoMsg' + (dbg.runId ? '[' + dbg.runId + (dbg.index ? ' ' + dbg.index + '/' + dbg.total : '') + ']' : '') + ':';
        const t0 = Date.now();
        // Rastreio das fases deste manager: fica no log e dentro do erro enviado
        // para o Sheets, para se saber exactamente em que passo é que correu mal.
        const trace = dbg.trace || (dbg.trace = {});
        trace.frame = String((frame && frame.id) || '');
        trace.receiver = String(receiverName || '');
        trace.uid = String(receiverUid || '');
        trace.phases = trace.phases || {};
        let tracePrev = t0;
        const markPhase = (name) => {
            const now = Date.now();
            trace.phases[name] = now - tracePrev;
            tracePrev = now;
            return trace.phases[name];
        };
        const fail = (stage, reason) => {
            trace.failStage = stage;
            trace.failReason = String(reason || 'Falha desconhecida');
            trace.total = Date.now() - t0;
            if (failure) {
                failure.stage = stage;
                failure.reason = trace.failReason;
                failure.trace = trace;
            }
            return false;
        };
        // Guarda as métricas de rede da fase que acabou de terminar.
        const addNet = (name, fromMs) => {
            try {
                const s = zoeNetStats(frame, fromMs, Date.now());
                if (!s.line) return;
                trace.rede = (trace.rede ? trace.rede + ' ; ' : '') + name + '[' + s.verdict + ': ' + s.line + ']';
                if (s.verdict !== 'ok' && s.verdict !== 'desconhecido' && !trace.redeVeredicto) {
                    trace.redeVeredicto = s.verdict + ' na fase ' + name;
                }
            } catch(e) {}
        };
        const uid = String(receiverUid);
        const profileUrl = 'https://www.managerzone.com/?p=profile&uid=' + uid + '&_nocache=' + Date.now();
        const bodyText = String(body || '');
        const bodyLinesPreview = bodyText.split(/\r?\n/).slice(0, 3).map(l => l.slice(0, 100));
        console.log(tag, 'sendPrivateMessage START | sport=' + sport + ' | receiver=' + receiverName + ' | uid=' + uid + ' | bodyLen=' + bodyText.length + ' | bodyLines=' + bodyLinesPreview.length + ' | preview=' + JSON.stringify(bodyLinesPreview) + ' | frameSrc=' + String(frame.src || '').slice(0, 140));
        console.log(tag, 'estado inicial | ' + zoeChatFrameState(frame, uid));
        await loadInFrame(frame, profileUrl);
        markPhase('perfil');
        addNet('perfil', t0);
        console.log(tag, 'perfil carregado em ' + (Date.now() - t0) + 'ms | ' + zoeChatFrameState(frame, uid));
        const cleanLabel = (txt) => String(txt || '').replace(/[:：\s]+$/, '').trim().toLowerCase();
        const loginLabels = ['login', 'username', 'utilizador', 'user', 'nome de utilizador', 'nickname'];
        const profileLogin = await waitForInFrameLogged(frame, (f) => {
            const d = f.contentDocument;
            if (!d) return null;
            const rows = d.querySelectorAll('table tr');
            for (const tr of rows) {
                const cells = tr.querySelectorAll('td, th');
                if (cells.length >= 2 && loginLabels.includes(cleanLabel(cells[0].textContent))) {
                    const v = (cells[1].textContent || '').trim();
                    if (v) return v;
                }
            }
            const allCells = d.querySelectorAll('td, th, dt, li, label, span, div, b, strong');
            for (const cell of allCells) {
                if (cell.tagName === 'A') continue;
                const closestLink = cell.closest('a');
                if (closestLink && closestLink.getAttribute('href')) continue;
                const inNav = cell.closest('nav, header, .nav, .top-bar, .menu, #header');
                if (inNav) continue;
                if (!loginLabels.includes(cleanLabel(cell.textContent))) continue;
                const next = cell.nextElementSibling;
                if (next) {
                    const v = (next.textContent || '').trim().replace(/\s+/g, ' ');
                    if (v && v.length < 60 && !loginLabels.includes(cleanLabel(v))) return v;
                }
                const row = cell.closest('tr');
                if (row) {
                    const c = row.querySelectorAll('td, th');
                    for (let k = 0; k < c.length; k++) {
                        if (c[k] === cell) continue;
                        const v = (c[k].textContent || '').trim();
                        if (v && v.length < 60) return v;
                    }
                }
            }
            return null;
        }, 25000, 300, tag + ' campo Login', uid);
        markPhase('login');
        if (profileLogin && profileLogin.toLowerCase() !== String(receiverName || '').trim().toLowerCase()) {
            console.error(tag, 'PERFIL ERRADO | abriu para "' + profileLogin + '", esperava-se "' + receiverName + '" (uid ' + uid + ') | ' + zoeChatFrameState(frame, uid));
            return fail('profile', 'Perfil abriu para "' + profileLogin + '" em vez de "' + receiverName + '"');
        }
        if (profileLogin) {
            console.log(tag, 'login do perfil confirmado = ' + profileLogin + ' (match com *user*)');
        } else {
            let profileSnippet = '';
            try {
                const d = frame.contentDocument;
                const title = d && d.title ? d.title : '';
                const h1 = d && d.querySelector('h1');
                const table = d && d.querySelector('table');
                profileSnippet = (title ? 'TITLE: ' + title + ' | ' : '') + (h1 ? 'H1: ' + (h1.textContent || '').trim() + ' | ' : '') + (table ? table.outerHTML.substring(0, 1500) : (d && d.body ? d.body.innerHTML.substring(0, 900) : ''));
            } catch(e) {}
            console.warn(tag, 'campo Login não encontrado no perfil de ' + receiverName + ' (uid ' + uid + '), a validar pelo link de mensagens | ' + zoeChatFrameState(frame, uid));
            if (profileSnippet) console.warn(tag, 'campo Login não encontrado — snippet | perfil=' + receiverName + ' | uid=' + uid + ' | ' + profileSnippet);
        }
        let linkCandidates = [];
        try {
            const d = frame.contentDocument;
            linkCandidates = Array.prototype.slice.call(d.querySelectorAll('a.messenger-link, a[href*="p=messenger"], a[href*="p=messages"]'), 0, 10).map(function(a) { return String(a.getAttribute('href') || '').slice(0, 180); });
        } catch(e) {}
        console.log(tag, 'links de mensagens no perfil (' + linkCandidates.length + '): ' + JSON.stringify(linkCandidates));
        const link = await waitForInFrameLogged(frame, (f) => {
            const d = f.contentDocument;
            if (!d) return null;
            return d.querySelector('a.messenger-link[href*="uid=' + uid + '"]') ||
                   d.querySelector('a.messenger-link') ||
                   d.querySelector('a[href*="p=messenger"][href*="uid=' + uid + '"]') ||
                   d.querySelector('a[href*="p=messages"][href*="uid=' + uid + '"]') ||
                   d.querySelector('a[href*="p=messenger"]') ||
                   d.querySelector('a[href*="p=messages"]');
        }, 20000, 300, tag + ' link de mensagens', uid);
        markPhase('link');
        if (!link) {
            let linkSnippet = '';
            try {
                const d = frame.contentDocument;
                const body = d && d.body;
                if (body) {
                    const links = body.querySelectorAll('a[href*="messenger"], a[href*="p=messages"], a[href*="uid=' + uid + '"]');
                    linkSnippet = Array.prototype.slice.call(links, 0, 6).map(a => a.outerHTML).join(' ');
                    if (!linkSnippet) linkSnippet = body.innerHTML.substring(0, 1000);
                }
            } catch(e) {}
            console.error(tag, 'LINK DE MENSAGENS NÃO ENCONTRADO | perfil=' + receiverName + ' | uid=' + uid + ' | ' + zoeChatFrameState(frame, uid));
            if (linkSnippet) console.error(tag, 'LINK DE MENSAGENS NÃO ENCONTRADO — links/snippet | perfil=' + receiverName + ' | uid=' + uid + ' | ' + linkSnippet);
            return fail('messenger-link', 'Link de mensagens não encontrado no perfil');
        }
        const href = link.getAttribute('href') || '';
        console.log(tag, 'link escolhido: ' + String(href).slice(0, 200) + ' | onclick=' + String(link.getAttribute('onclick') || '').slice(0, 160) + ' | outerHTML=' + String(link.outerHTML || '').slice(0, 240));
        if (href.indexOf('uid=' + uid) < 0) {
            console.error(tag, 'PERFIL NÃO CORRESPONDE AO UID | esperado=' + uid + ' | href=' + href + ' | ' + zoeChatFrameState(frame, uid));
            return fail('profile-uid', 'Link de mensagens não corresponde ao uid ' + uid);
        }
        let initTried = false;
        let initError = '';
        const tMsgStart = Date.now();
        const messenger = await waitForInFrameLogged(frame, (f) => {
            const w = f.contentWindow;
            const d = f.contentDocument;
            if (!w || !d || !d.getElementById('messenger-dialog-wrapper')) return null;
            const m = w.mz && w.mz.messenger;
            if (!m || typeof m.dialog !== 'function') return null;
            if (m.eventsBound) return m;
            if (!initTried) {
                initTried = true;
                try {
                    m.initialize();
                    console.log(tag, 'mz.messenger.initialize() forçado para ' + receiverName);
                } catch(e) {
                    initError = e && e.message ? e.message : String(e);
                    console.warn(tag, 'falha ao forçar initialize() do messenger: ' + initError);
                }
            }
            return m.eventsBound ? m : null;
        }, 60000, 300, tag + ' mz.messenger pronto', uid);
        markPhase('messenger');
        addNet('messenger', tMsgStart);
        trace.initForced = !!initTried;
        if (initError) trace.initError = String(initError).slice(0, 200);
        console.log(tag, 'estado após espera do messenger | initTried=' + initTried + ' | initError=' + (initError || 'none') + ' | ' + zoeChatFrameState(frame, uid));
        let dialogOpened = false;
        let messengerApi = null;
        try {
            const w = frame.contentWindow;
            messengerApi = w.mz && w.mz.messenger;
        } catch(e) {}
        if (!messengerApi) messengerApi = messenger;
        const canDialog = !!(messengerApi && typeof messengerApi.dialog === 'function');
        const hasWrapper = !!(frame.contentDocument && frame.contentDocument.getElementById('messenger-dialog-wrapper'));
        console.log(tag, 'API messenger | canDialog=' + canDialog + ' | eventsBound=' + !!(messengerApi && messengerApi.eventsBound) + ' | wrapper=' + hasWrapper + ' | hasMessengerObj=' + !!messenger);
        if (canDialog && hasWrapper) {
            try {
                const dialogReturn = messengerApi.dialog(uid);
                dialogOpened = true;
                console.log(tag, 'diálogo aberto via mz.messenger.dialog(' + uid + ') | retorno=' + String(dialogReturn).slice(0, 80));
            } catch(e) {
                console.warn(tag, 'falha ao abrir diálogo diretamente: ' + (e && e.stack ? e.stack : e));
            }
        }
        if (!dialogOpened) {
            const clicked = clickInFrame(frame, link);
            console.log(tag, 'fallback clique no link do messenger | resultado=' + clicked + ' | ' + zoeChatFrameState(frame, uid));
        }
        const tCaixaStart = Date.now();
        const input = await waitForInFrameLogged(frame, (f) => {
            const d = f.contentDocument;
            if (!d) return null;
            const el = d.getElementById('message-input-' + uid);
            const dlg = d.getElementById('messenger-dialog-' + uid);
            if (!el || !dlg) return null;
            if (dlg.classList.contains('minimized')) {
                const header = dlg.querySelector('.messenger-dialog-header');
                if (header) clickInFrame(f, header);
                return null;
            }
            if (el.getClientRects().length === 0) return null;
            return el;
        }, 60000, 300, tag + ' caixa de mensagem', uid);
        markPhase('caixa');
        addNet('caixa', tCaixaStart);
        if (!input) {
            let frameInfo = '';
            let dlgInfo = '';
            try {
                const w = frame.contentWindow;
                const d = frame.contentDocument;
                frameInfo = ' (url: ' + w.location.href + ', dialogs: ' + d.querySelectorAll('.messenger-dialog').length + ', inputs: ' + d.querySelectorAll('[id^="message-input-"]').length + ', eventsBound: ' + !!(w.mz && w.mz.messenger && w.mz.messenger.eventsBound) + ')';
                const dlg = d.getElementById('messenger-dialog-' + uid);
                if (dlg) {
                    dlgInfo = ' | dialogClass="' + String(dlg.className || '') + '" | dialogText="' + String(dlg.innerText || '').replace(/\s+/g, ' ').slice(-700) + '"';
                } else if (d.body) {
                    dlgInfo = ' | bodySnippet="' + String(d.body.innerText || '').replace(/\s+/g, ' ').slice(-700) + '"';
                }
            } catch(e) {}
            console.error(tag, 'CAIXA DE MENSAGEM NÃO APARECEU | receiver=' + receiverName + ' | uid=' + uid + frameInfo + ' | ' + zoeChatFrameState(frame, uid));
            if (dlgInfo) console.error(tag, 'CAIXA DE MENSAGEM NÃO APARECEU — detalhe | receiver=' + receiverName + ' | uid=' + uid + dlgInfo);
            return fail('message-input', 'Caixa de mensagem não apareceu');
        }
        input.focus();
        console.log(tag, 'input encontrado | tag=' + input.tagName + ' | class=' + String(input.className || '') + ' | contenteditable=' + String(input.getAttribute('contenteditable')) + ' | rects=' + input.getClientRects().length + ' | textLen=' + String(input.innerText || input.textContent || '').length);
        try {
            const active = frame.contentDocument.activeElement;
            console.log(tag, 'input.focus() | activeElement=' + (active ? (active.tagName + (active.id ? '#' + active.id : '')) : 'null'));
        } catch(e) {}
        const lines = String(body || '').split(/\r?\n/).map(l => l.trim()).filter(l => l.length > 0);
        const linesToSend = lines.length > 0 ? lines : [String(body || '').trim()];
        let sentCount = 0;
        let beforeCount = frame.contentDocument.querySelectorAll('#messenger-dialog-' + uid + ' .messenger-row.you').length;
        let dialogRowsAll = 0;
        try { dialogRowsAll = frame.contentDocument.querySelectorAll('#messenger-dialog-' + uid + ' .messenger-row').length; } catch(e) {}
        console.log(tag, 'linhas a enviar=' + linesToSend.length + ' | beforeCount=' + beforeCount + ' | dialogRows=' + dialogRowsAll);
        for (let li = 0; li < linesToSend.length; li++) {
            const line = linesToSend[li];
            input.focus();
            input.innerText = line;
            let inputState = '';
            try {
                inputState = 'innerTextLen=' + String(input.innerText || '').length + ' | textLen=' + String(input.textContent || '').length + ' | valueLen=' + String(input.value || '').length + ' | htmlLen=' + String(input.innerHTML || '').length;
            } catch(e) {
                inputState = 'inputStateError=' + (e && e.message ? e.message : e);
            }
            try {
                const evt = frame.contentDocument.createEvent('Event');
                evt.initEvent('input', true, false);
                input.dispatchEvent(evt);
            } catch(e) {}
            const sendBtn = frame.contentDocument.querySelector('#messenger-dialog-' + uid + ' .messenger-send-button');
            if (!sendBtn) {
                let dlgHtml = '';
                try {
                    const dlg = frame.contentDocument.getElementById('messenger-dialog-' + uid);
                    dlgHtml = dlg ? dlg.innerHTML.slice(-1200) : '';
                } catch(e) {}
                console.error(tag, 'SEND BUTTON NÃO ENCONTRADO | linha=' + (li + 1) + '/' + linesToSend.length + ' | texto="' + line.substring(0, 80) + '" | ' + zoeChatFrameState(frame, uid));
                if (dlgHtml) console.error(tag, 'SEND BUTTON NÃO ENCONTRADO — dialogHTML | linha=' + (li + 1) + '/' + linesToSend.length + ' | ' + dlgHtml);
                return fail('send-button', 'Botão de enviar não encontrado na linha ' + (li + 1));
            }
            const first = line.substring(0, 60);
            let btnState = '';
            try {
                btnState = 'class=' + String(sendBtn.className || '') + ' | disabled=' + (sendBtn.disabled === true || sendBtn.getAttribute('disabled') !== null) + ' | rects=' + sendBtn.getClientRects().length + ' | html=' + String(sendBtn.outerHTML || '').slice(0, 160);
            } catch(e) {
                btnState = 'btnStateError=' + (e && e.message ? e.message : e);
            }
            console.log(tag, 'linha ' + (li + 1) + '/' + linesToSend.length + ' | len=' + line.length + ' | first="' + first + '" | input: ' + inputState + ' | btn: ' + btnState + ' | rowsAntes=' + beforeCount);
            const clicked = clickInFrame(frame, sendBtn);
            console.log(tag, 'clique send=' + clicked + ' | rowsAntes=' + beforeCount);
            const sent = await waitForInFrameLogged(frame, (f) => {
                const d = f.contentDocument;
                if (!d) return null;
                const rows = d.querySelectorAll('#messenger-dialog-' + uid + ' .messenger-row.you');
                if (rows.length <= beforeCount) return null;
                for (let i = rows.length - 1; i >= beforeCount; i--) {
                    if (first && (rows[i].textContent || '').indexOf(first) >= 0) return true;
                }
                return null;
            }, 40000, 100, tag + ' confirmação linha ' + (li + 1), uid);
            if (sent) {
                beforeCount = frame.contentDocument.querySelectorAll('#messenger-dialog-' + uid + ' .messenger-row.you').length;
                sentCount++;
                let lastRowInfo = '';
                try {
                    const rows = frame.contentDocument.querySelectorAll('#messenger-dialog-' + uid + ' .messenger-row.you');
                    const last = rows.length ? rows[rows.length - 1] : null;
                    if (last) lastRowInfo = ' | lastRowId=' + last.id + ' | lastRowText="' + String(last.textContent || '').replace(/\s+/g, ' ').slice(0, 100) + '"';
                } catch(e) {}
                console.log(tag, 'linha ' + (li + 1) + ' CONFIRMADA | rowsAgora=' + beforeCount + lastRowInfo);
            } else {
                let dlgText = '', dlgHtml = '', lastRows = '';
                try {
                    const dlg = frame.contentDocument.getElementById('messenger-dialog-' + uid);
                    if (dlg) {
                        dlgText = String(dlg.innerText || '').replace(/\s+/g, ' ').slice(-900);
                        dlgHtml = dlg.innerHTML.slice(-600);
                        const rows = dlg.querySelectorAll('.messenger-row');
                        lastRows = Array.prototype.slice.call(rows, Math.max(0, rows.length - 3)).map(function(r) {
                            return (r.id || '?') + '|' + String(r.className || '').replace(/\s+/g, '.') + '|' + String(r.textContent || '').replace(/\s+/g, ' ').slice(0, 90);
                        }).join(' || ');
                    }
                } catch(e) {}
                console.warn(tag, 'LINHA SEM CONFIRMAÇÃO | linha=' + (li + 1) + '/' + linesToSend.length + ' | texto="' + first + '" | ' + zoeChatFrameState(frame, uid));
                if (lastRows) console.warn(tag, 'LINHA SEM CONFIRMAÇÃO — últimas rows | linha=' + (li + 1) + '/' + linesToSend.length + ' | ' + lastRows);
                if (dlgText || dlgHtml) console.warn(tag, 'LINHA SEM CONFIRMAÇÃO — conteúdo | linha=' + (li + 1) + '/' + linesToSend.length + ' | dialogText="' + dlgText + '" | dialogHTML=' + dlgHtml);
                return fail('confirmation', 'Linha ' + (li + 1) + ' não confirmada após envio');
            }
        }
        markPhase('linhas');
        trace.lines = sentCount + '/' + linesToSend.length;
        console.log(tag, 'PM FIM | ' + receiverName + ' — ' + sentCount + '/' + linesToSend.length + ' linhas confirmadas | total=' + (Date.now() - t0) + 'ms | ' + formatMsgTrace(trace));
        if (sentCount === linesToSend.length) {
            // A mensagem completa já foi enviada e confirmada linha a linha.
            // Só agora se fecha o painel do messenger deste manager.
            trace.closed = await closeMessengerDialog(frame, uid, tag);
            markPhase('fecho');
            trace.total = Date.now() - t0;
            console.log(tag, 'RESUMO ' + receiverName + ' | ' + formatMsgTrace(trace));
            return true;
        }
        return fail('confirmation', 'Apenas ' + sentCount + '/' + linesToSend.length + ' linhas foram confirmadas');
    }

    function getSportAccent(sport) {
        return sport === 'hockey' ? '#2196f3' : '#4caf50';
    }

    // Caixa de estado do Clash ("A detetar federações…", "Publicação cancelada"…):
    // Futebol: verde relva #5d7f13 com contorno verde-escuro; hóquei: azuis.
    function getSportStatusColors(sport) {
        return sport === 'hockey'
            ? { bg: '#0f2a44', border: '#2196f3', text: '#e3f2fd' }
            : { bg: '#5d7f13', border: '#3a4f0c', text: '#ffffff' };
    }

    // "A tabela da Jornada X já foi gerada" é um erro que fica em destaque:
    // caixa vermelha (#930000) com texto branco, em vez do verde do desporto.
    function showRoundAlreadyGenerated(statusEl, round) {
        if (!statusEl) return;
        statusEl.style.background = '#930000';
        statusEl.style.borderColor = '#5c0000';
        statusEl.style.color = '#ffffff';
        statusEl.innerHTML = '<span style="color:#ffffff">' + t('errorRoundAlreadyGenerated') + ' ' + round + ' ' + t('errorRoundAlreadyGeneratedSuffix') + '</span>';
    }

    // Tempo que o script passou parado à espera do utilizador na modal de
    // confirmação. Começa no pedido de confirmação (requestedAt) — e não na
    // abertura da modal, porque com a aba escondida a modal só aparece quando
    // o utilizador regressa — e termina no clique em "Enviar" ou, sem clique,
    // no fecho da modal. Este intervalo não é trabalho do script e é
    // descontado à duração total (log2: 36m5s passavam a ~1m20s).
    function userWaitMsFromTiming(timing) {
        if (!timing) return 0;
        const start = timing.requestedAt || timing.openedAt;
        const end = timing.sendClickedAt || timing.closedAt;
        if (!start || !end || end < start) return 0;
        return end - start;
    }

        function confirmAutoMessageSend(sport, missing, showDefer, isChat, timing) {
        return new Promise(resolve => {
            const t0 = Date.now();
            const timingRef = timing || {};
            // O pedido de confirmação é o instante em que o script deixa de
            // trabalhar e passa a depender do utilizador (ver userWaitMsFromTiming).
            timingRef.requestedAt = t0;
            const selfUser = (typeof detectCurrentUser === 'function' && detectCurrentUser()) || '';
            const beforeSelf = missing.slice();
            if (selfUser) {
                const selfKey = normalizeManagerName_(selfUser);
                missing = missing.filter(m => normalizeManagerName_(m.name) !== selfKey);
            }
            if (!missing.length) {
                console.log('ZOE AutoMsg: confirmação sem managers após excluir o próprio utilizador, sem abrir modal');
                resolve(false);
                return;
            }
            console.log('ZOE AutoMsg: confirmação START | sport=' + sport + ' | isChat=' + !!isChat + ' | showDefer=' + !!showDefer + ' | visibility=' + document.visibilityState + ' | selfUser=' + (selfUser || '?') + ' | antes=' + beforeSelf.length + ' | depoisSelf=' + missing.length + ' | removidos=' + JSON.stringify(beforeSelf.filter(m => selfUser && normalizeManagerName_(m.name) === normalizeManagerName_(selfUser)).map(m => m.name)) + ' | managers=' + JSON.stringify(missing.map(m => m.name + '#' + m.uid)));
            const doc = document;
            const showModal = () => {
                const accent = getSportAccent(sport);
                const overlay = doc.createElement('div');
                // z-index acima da modal do aviso do próprio (10000004): as duas
                // são independentes e, se o aviso já estiver aberto, a modal do
                // lembrete aparece POR CIMA (antes ficava por baixo, invisível e
                // sem forma de responder).
                overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;z-index:10000007;background:rgba(0,0,0,0.5);display:flex;align-items:center;justify-content:center';
                const modal = doc.createElement('div');
                modal.style.cssText = 'background:#1a1a2e;border:2px solid ' + accent + ';border-radius:10px;padding:16px 10px;font-family:Arial,sans-serif;color:#eee;font-size:13px;width:85%;max-width:460px;max-height:80vh;overflow-y:auto;box-shadow:0 4px 24px rgba(0,0,0,0.7)';
                const esc = (n) => String(n || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
                const exclusions = isChat ? getChatExclusions(sport) : {};
                const namesHtml = missing.map(m => {
                    const exclReason = isChat ? (exclusions[m.uid] || null) : null;
                    const checked = exclReason ? '' : ' checked';
                    const reasonAttr = exclReason ? ' data-reason="' + esc(exclReason) + '"' : '';
                    return '<div style="padding:2px 0"><label style="display:flex;align-items:center;gap:6px;cursor:pointer"><input type="checkbox" class="zoe-amsg-confirm-cb" value="' + m.uid + '"' + checked + '> <span class="zoe-chat-name" data-uid="' + m.uid + '"' + reasonAttr + (exclReason ? ' style="color:#ffb74d;border-bottom:1px dashed #ffb74d;cursor:help"' : '') + '>' + esc(m.name) + '</span>' + (m.team ? ' (' + esc(m.team) + ')' : '') + (m.isMain ? ' <span style="color:#ffc107">(Membro Principal)</span>' : '') + '</label></div>';
                }).join('');
                modal.innerHTML = '<div style="display:flex;align-items:center;margin-bottom:12px;position:relative"><b style="font-size:14px;color:' + accent + ';width:100%;text-align:center">' + t('chatConfirmTitle') + '</b><span id="zoe-amsg-confirm-x" style="cursor:pointer;font-size:16px;color:#999;position:absolute;right:0;top:0">&times;</span></div>';
                modal.innerHTML += '<div style="margin-bottom:8px;color:#eee">' + t('chatConfirmMessage') + ' <b>' + missing.length + '</b> ' + t('chatConfirmManagers') + '</div>';
                modal.innerHTML += '<div style="background:#16213e;border:1px solid #555;border-radius:6px;padding:8px 10px;margin-bottom:6px;max-height:200px;overflow-y:auto">' + namesHtml + '</div>';
                modal.innerHTML += '<div style="font-size:11px;color:#888;margin-bottom:6px">' + t('chatConfirmInstruction') + '</div>';
                modal.innerHTML += '<div style="font-size:11px;color:#888;margin-bottom:12px">' + t('chatConfirmPermission') + '</div>';
                modal.innerHTML += '<div style="display:flex;justify-content:flex-end;align-items:center;gap:8px;flex-wrap:wrap"><button id="zoe-amsg-confirm-cancel" style="background:#555;color:#fff;border:none;padding:6px 16px;border-radius:4px;cursor:pointer;font-size:12px">' + t('chatConfirmCancel') + '</button>' + (showDefer ? '<button id="zoe-amsg-confirm-defer" style="background:#ff9800;color:#fff;border:none;padding:6px 16px;border-radius:4px;cursor:pointer;font-size:12px">' + t('chatConfirmDefer') + '</button>' : '') + '<button id="zoe-amsg-confirm-send" style="background:' + accent + ';color:#fff;border:none;padding:6px 16px;border-radius:4px;cursor:pointer;font-size:12px">' + t('chatConfirmSend') + '</button></div>';
                overlay.appendChild(modal);
                doc.body.appendChild(overlay);
                timingRef.openedAt = Date.now();
                try {
                    const cbs = overlay.querySelectorAll('.zoe-amsg-confirm-cb');
                    const checkedCount = Array.prototype.filter.call(cbs, cb => cb.checked).length;
                    console.log('ZOE AutoMsg: confirmação MODAL ABERTO | checkboxes=' + cbs.length + ' | checked=' + checkedCount + ' | exclusions=' + JSON.stringify(isChat ? getChatExclusions(sport) : {}) + ' | overlayNoDOM=' + !!doc.body.contains(overlay));
                } catch(e) {
                    console.warn('ZOE AutoMsg: erro ao inspecionar modal: ' + (e && e.message ? e.message : e));
                }
                let tip = null;
                const hideTip = () => { if (tip) { tip.remove(); tip = null; } };
                const showTip = (el) => {
                    if (!el || !el.dataset.reason) return;
                    hideTip();
                    tip = doc.createElement('div');
                    tip.style.cssText = 'position:fixed;z-index:10000003;background:#16213e;border:1px solid #ffb74d;color:#eee;font-size:12px;padding:6px 10px;border-radius:6px;box-shadow:0 4px 12px rgba(0,0,0,0.6);max-width:300px;white-space:pre-wrap;pointer-events:none';
                    tip.textContent = 'Motivo da Exclusão: ' + el.dataset.reason;
                    doc.body.appendChild(tip);
                    const r = el.getBoundingClientRect();
                    tip.style.left = Math.min(r.left, window.innerWidth - tip.offsetWidth - 8) + 'px';
                    tip.style.top = (r.bottom + 6) + 'px';
                };
                const close = (val) => {
                    timingRef.closedAt = Date.now();
                    console.log('ZOE AutoMsg: confirmação FECHADA | decisão=' + JSON.stringify(val) + ' | duração=' + (Date.now() - t0) + 'ms');
                    hideTip();
                    overlay.remove();
                    resolve(val);
                };
                const askCancelConfirm = () => new Promise(resolveC => {
                    const co = doc.createElement('div');
                    co.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;z-index:10000002;background:rgba(0,0,0,0.6);display:flex;align-items:center;justify-content:center';
                    const cm = doc.createElement('div');
                    // Confirmação do cancelamento do Lembrete do Desafio: usa o
                    // verde do desporto (como a modal do lembrete). O vermelho
                    // (#f44336) fica reservado ao aviso do próprio desafio —
                    // antes esta caixa era vermelha e parecia ser o aviso do
                    // selfchallenge (log1 de 05/12 00:58: clique em Cancelar →
                    // caixa vermelha "Tem a certeza?").
                    const cancelAccent = getSportAccent(sport);
                    cm.style.cssText = 'background:#1a1a2e;border:2px solid ' + cancelAccent + ';border-radius:10px;padding:16px;font-family:Arial,sans-serif;color:#eee;font-size:13px;width:85%;max-width:400px;box-shadow:0 4px 24px rgba(0,0,0,0.7)';
                    cm.innerHTML = '<div style="margin-bottom:12px;line-height:1.5">' + t('cancelConfirmMessage') + '</div>';
                    cm.innerHTML += '<div style="display:flex;justify-content:flex-end;align-items:center;gap:8px"><button id="zoe-amsg-cancel-no" style="background:#555;color:#fff;border:none;padding:6px 16px;border-radius:4px;cursor:pointer;font-size:12px">' + t('cancelConfirmNo') + '</button><button id="zoe-amsg-cancel-yes" style="background:' + cancelAccent + ';color:#fff;border:none;padding:6px 16px;border-radius:4px;cursor:pointer;font-size:12px">' + t('cancelConfirmYes') + '</button></div>';
                    co.appendChild(cm);
                    doc.body.appendChild(co);
                    const done = (v) => { co.remove(); resolveC(v); };
                    co.querySelector('#zoe-amsg-cancel-no').onclick = () => done(false);
                    co.querySelector('#zoe-amsg-cancel-yes').onclick = () => done(true);
                    co.addEventListener('mousedown', (e) => { if (e.target === co) done(false); });
                });
                overlay.querySelector('#zoe-amsg-confirm-send').onclick = () => {
                    const checked = Array.prototype.filter.call(overlay.querySelectorAll('.zoe-amsg-confirm-cb'), cb => cb.checked).map(cb => cb.value);
                    console.log('ZOE AutoMsg: confirmação CLIQUE ENVIAR | checked=' + JSON.stringify(checked));
                    if (checked.length === 0) {
                        alert(t('chatSelectManager'));
                        return;
                    }
                    timingRef.sendClickedAt = Date.now();
                    close(checked);
                };
                overlay.querySelector('#zoe-amsg-confirm-cancel').onclick = async () => {
                    console.log('ZOE AutoMsg: confirmação CLIQUE CANCELAR');
                    const sure = await askCancelConfirm();
                    console.log('ZOE AutoMsg: confirmação cancelamento confirmado=' + sure);
                    if (sure) close('cancel');
                };
                const deferBtn = overlay.querySelector('#zoe-amsg-confirm-defer');
                if (deferBtn) deferBtn.onclick = () => { console.log('ZOE AutoMsg: confirmação CLIQUE ADIAR'); close('defer'); };
                overlay.querySelector('#zoe-amsg-confirm-x').onclick = () => { console.log('ZOE AutoMsg: confirmação CLIQUE X'); close(false); };
                overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) { console.log('ZOE AutoMsg: confirmação CLIQUE FORA DO MODAL'); close(false); } });
                if (isChat) {
                    const openReasonModal = (cbEl) => new Promise(resolveR => {
                        const nameSpan = cbEl.closest('label').querySelector('.zoe-chat-name');
                        const ro = doc.createElement('div');
                        ro.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;z-index:10000002;background:rgba(0,0,0,0.6);display:flex;align-items:center;justify-content:center';
                        const rm = doc.createElement('div');
                        rm.style.cssText = 'background:#1a1a2e;border:2px solid #f44336;border-radius:10px;padding:16px 10px;font-family:Arial,sans-serif;color:#eee;font-size:13px;width:85%;max-width:420px;box-shadow:0 4px 24px rgba(0,0,0,0.7)';
                        rm.innerHTML = '<div style="display:flex;align-items:center;margin-bottom:12px;position:relative"><b style="font-size:14px;color:#f44336;width:100%;text-align:center">Motivo da Exclusão</b><span id="zoe-chat-excl-x" style="cursor:pointer;font-size:16px;color:#999;position:absolute;right:0;top:0">&times;</span></div>';
                        rm.innerHTML += '<div style="margin-bottom:8px;color:#eee">Porque é que <b>' + esc(nameSpan.textContent) + '</b> não deve receber a mensagem privada?</div>';
                        rm.innerHTML += '<textarea id="zoe-chat-excl-reason" style="width:100%;padding:6px;border:1px solid #555;border-radius:4px;background:#16213e;color:#eee;font-size:12px;box-sizing:border-box;resize:vertical;min-height:70px" placeholder="Escreve o motivo..."></textarea>';
                        rm.innerHTML += '<div style="font-size:11px;color:#888;margin-top:4px">Este motivo fica guardado e será mostrado ao passar o rato por cima do manager nas próximas jornadas (o manager fica excluído até o re-ativares).</div>';
                        rm.innerHTML += '<div style="display:flex;justify-content:flex-end;align-items:center;gap:8px;margin-top:12px"><button id="zoe-chat-excl-cancel" style="background:#555;color:#fff;border:none;padding:6px 16px;border-radius:4px;cursor:pointer;font-size:12px">Cancelar</button><button id="zoe-chat-excl-save" style="background:#f44336;color:#fff;border:none;padding:6px 16px;border-radius:4px;cursor:pointer;font-size:12px">Guardar</button></div>';
                        ro.appendChild(rm);
                        doc.body.appendChild(ro);
                        const done = (reason) => { ro.remove(); resolveR(reason); };
                        const reasonTa = rm.querySelector('#zoe-chat-excl-reason');
                        reasonTa.focus();
                        rm.querySelector('#zoe-chat-excl-save').onclick = () => {
                            const val = reasonTa.value.trim();
                            if (!val) { alert('Escreve um motivo para a exclusão.'); return; }
                            done(val);
                        };
                        rm.querySelector('#zoe-chat-excl-cancel').onclick = () => done(null);
                        rm.querySelector('#zoe-chat-excl-x').onclick = () => done(null);
                        ro.addEventListener('mousedown', (e) => { if (e.target === ro) done(null); });
                    });
                    overlay.querySelectorAll('.zoe-chat-name').forEach(n => {
                        n.addEventListener('mouseenter', () => showTip(n));
                        n.addEventListener('mouseleave', hideTip);
                    });
                    overlay.querySelectorAll('.zoe-amsg-confirm-cb').forEach(cb => {
                        cb.addEventListener('change', async () => {
                            const uid = cb.value;
                            const nameSpan = overlay.querySelector('.zoe-chat-name[data-uid="' + uid + '"]');
                            console.log('ZOE AutoMsg: confirmação CHECKBOX | uid=' + uid + ' | checked=' + cb.checked + ' | nome=' + (nameSpan ? nameSpan.textContent : '?'));
                            if (!cb.checked) {
                                const reason = await openReasonModal(cb);
                                console.log('ZOE AutoMsg: confirmação motivo exclusão | uid=' + uid + ' | reason=' + JSON.stringify(reason));
                                if (reason) {
                                    saveChatExclusion(sport, uid, reason);
                                    if (nameSpan) {
                                        nameSpan.dataset.reason = reason;
                                        nameSpan.style.color = '#ffb74d';
                                        nameSpan.style.borderBottom = '1px dashed #ffb74d';
                                        nameSpan.style.cursor = 'help';
                                    }
                                } else {
                                    cb.checked = true;
                                }
                            } else {
                                removeChatExclusion(sport, uid);
                                console.log('ZOE AutoMsg: confirmação exclusão removida | uid=' + uid + ' | exclusions=' + JSON.stringify(getChatExclusions(sport)));
                                if (nameSpan) {
                                    delete nameSpan.dataset.reason;
                                    nameSpan.style.color = '';
                                    nameSpan.style.borderBottom = '';
                                    nameSpan.style.cursor = '';
                                }
                            }
                        });
                    });
                }
            };
            if (doc.visibilityState === 'hidden') {
                console.log('ZOE AutoMsg: confirmação tab não ativa (hidden), a aguardar ficar visível | missing=' + missing.length);
                const onVis = () => {
                    console.log('ZOE AutoMsg: confirmação visibilitychange | state=' + doc.visibilityState);
                    if (doc.visibilityState === 'visible') {
                        doc.removeEventListener('visibilitychange', onVis);
                        showModal();
                    }
                };
                doc.addEventListener('visibilitychange', onVis);
            } else {
                console.log('ZOE AutoMsg: confirmação tab visível, a abrir modal | missing=' + missing.length);
                showModal();
            }
        });
    }

    function showAutoMessageResult(sport, sentOk, failed, successNames, failNames) {
        const doc = document;
        const accent = getSportAccent(sport);
        const failedSome = failed > 0;
        const color = sentOk > 0 ? (failedSome ? '#f44336' : accent) : '#f44336';
        const overlay = doc.createElement('div');
        overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;z-index:10000002;background:rgba(0,0,0,0.5);display:flex;align-items:center;justify-content:center';
        const modal = doc.createElement('div');
        modal.style.cssText = 'background:#1a1a2e;border:2px solid ' + color + ';border-radius:10px;padding:16px 10px;font-family:Arial,sans-serif;color:#eee;font-size:13px;width:85%;max-width:460px;max-height:80vh;overflow-y:auto;box-shadow:0 4px 24px rgba(0,0,0,0.7)';
        const esc = (n) => String(n || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
        let html = '<div style="display:flex;align-items:center;margin-bottom:12px;position:relative"><b style="font-size:14px;color:' + color + ';width:100%;text-align:center">' + t('sendResultTitle') + '</b><span id="zoe-amsg-result-x" style="cursor:pointer;font-size:16px;color:#999;position:absolute;right:0;top:0">&times;</span></div>';
        if (sentOk > 0) {
            html += '<div style="margin-bottom:8px;color:#4caf50">' + t('sendSuccessMessage') + ' <b>' + sentOk + '</b> ' + t('sendSuccessManagers') + '</div>';
            html += '<div style="background:#16213e;border:1px solid #4caf50;border-radius:6px;padding:8px 10px;margin-bottom:12px;max-height:160px;overflow-y:auto">' + successNames.map(n => '<div style="padding:2px 0">• ' + esc(n) + '</div>').join('') + '</div>';
        } else {
            html += '<div style="margin-bottom:8px;color:#f44336">Nenhuma mensagem foi enviada.</div>';
        }
        if (failedSome) {
            html += '<div style="margin-bottom:8px;color:#f44336">Falhou o envio para <b>' + failed + '</b> manager(s):</div>';
            html += '<div style="background:#16213e;border:1px solid #f44336;border-radius:6px;padding:8px 10px;margin-bottom:12px;max-height:160px;overflow-y:auto">' + failNames.map(n => '<div style="padding:2px 0">• ' + esc(n) + '</div>').join('') + '</div>';
        }
        html += '<div style="display:flex;justify-content:flex-end;align-items:center;gap:12px"><button id="zoe-amsg-result-ok" style="background:' + accent + ';color:#fff;border:none;padding:6px 16px;border-radius:4px;cursor:pointer;font-size:12px">OK</button></div>';
        modal.innerHTML = html;
        overlay.appendChild(modal);
        doc.body.appendChild(overlay);
        const close = () => overlay.remove();
        overlay.querySelector('#zoe-amsg-result-ok').onclick = close;
        overlay.querySelector('#zoe-amsg-result-x').onclick = close;
        overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(); });
    }

    // Aviso mostrado quando, ao clicar em "Enviar", a aba Sync já diz LD?=Sim
    // para esta jornada (outro dispositivo enviou primeiro): nada é enviado.
    function showAutoMessageSyncSkip(sport) {
        const doc = document;
        const accent = getSportAccent(sport);
        const overlay = doc.createElement('div');
        overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;z-index:10000003;background:rgba(0,0,0,0.5);display:flex;align-items:center;justify-content:center';
        const modal = doc.createElement('div');
        modal.style.cssText = 'background:#1a1a2e;border:2px solid ' + accent + ';border-radius:10px;padding:16px 14px;font-family:Arial,sans-serif;color:#eee;font-size:13px;width:auto;max-width:440px;box-shadow:0 4px 24px rgba(0,0,0,0.7)';
        modal.innerHTML = '<div style="display:flex;align-items:center;margin-bottom:10px;position:relative"><b style="font-size:14px;color:' + accent + ';width:100%;text-align:center">' + t('automessageSyncSkipTitle') + '</b><span id="zoe-amsg-syncskip-x" style="cursor:pointer;font-size:16px;color:#999;position:absolute;right:0;top:0">&times;</span></div>' +
            '<div style="text-align:center;line-height:1.45;margin-bottom:14px">' + t('automessageSyncSkipBody') + '</div>' +
            '<div style="display:flex;justify-content:center"><button id="zoe-amsg-syncskip-ok" style="background:' + accent + ';color:#fff;border:none;padding:6px 18px;border-radius:4px;cursor:pointer;font-size:12px">OK</button></div>';
        overlay.appendChild(modal);
        doc.body.appendChild(overlay);
        const close = () => overlay.remove();
        overlay.querySelector('#zoe-amsg-syncskip-ok').onclick = close;
        overlay.querySelector('#zoe-amsg-syncskip-x').onclick = close;
        overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(); });
    }

    // Estado persistente do aviso vermelho do próprio desafio. Quando o
    // utilizador fecha o aviso (OK, ✕, clique fora) ou abre a página do Clash,
    // a jornada fica marcada como dispensada e o aviso não volta a aparecer
    // nessa jornada — sobrevive a recarregamentos. Na jornada seguinte o número
    // muda e o aviso volta a poder aparecer.
    function getSelfWarnAck(sport) {
        try {
            const raw = GM_getValue('zoe_selfwarn_ack_' + sport, 'null');
            const v = JSON.parse(raw);
            if (!v || v.round === undefined || v.round === null) return null;
            return v;
        } catch(e) { return null; }
    }
    function saveSelfWarnAck(sport, round) {
        if (round === undefined || round === null || String(round).trim() === '') {
            console.log('ZOE AutoMsg: aviso vermelho dispensado sem jornada conhecida, não marca o estado');
            return;
        }
        GM_setValue('zoe_selfwarn_ack_' + sport, JSON.stringify({ round: round, ts: Date.now() }));
        // Respondido: o "pendente" do arranque deixa de fazer sentido.
        clearSelfWarnPending(sport);
        console.log('ZOE AutoMsg: aviso vermelho dispensado na jornada #' + round + ' (não volta a aparecer nesta jornada)');
    }
    function selfWarnAcked(sport, round) {
        if (round === undefined || round === null || String(round).trim() === '') return false;
        const ack = getSelfWarnAck(sport);
        return !!(ack && String(ack.round) === String(round));
    }
    // "Avisa-me mais tarde" sobrevive a um refresh: o prazo e o contexto da
    // modal (federação, rival, adversário) ficam guardados por desporto. Sem
    // isto o aviso do próprio só voltava a aparecer quando o Lembrete do
    // Desafio corresse outra vez — as duas modais ficavam dependentes uma da
    // outra, o que não deve acontecer depois de cada uma ser adiada.
    const SELF_WARN_LATER_KEY = 'zoe_selfwarn_later_';

    function saveSelfWarnLater(sport, data) {
        try {
            const sp = sport || detectCurrentSport();
            // O adiamento passa a ser a única fonte de verdade: o "pendente"
            // (que faz o aviso voltar ao arrancar) sai daqui para não haver dois
            // temporizadores para o mesmo aviso. Volta a ser gravado quando a
            // modal aparecer outra vez.
            clearSelfWarnPending(sp);
            if (!data || !data.until) {
                GM_setValue(SELF_WARN_LATER_KEY + sp, 'null');
                zoeMirrorSet(SELF_WARN_LATER_KEY + sp, null);
                return;
            }
            const registo = {
                round: (data.round === undefined || data.round === null) ? '' : String(data.round),
                until: Number(data.until) || 0,
                fedName: String(data.fedName || ''),
                rivalName: String(data.rivalName || ''),
                opponentName: String(data.opponentName || ''),
                ts: Date.now(),
                tab: (typeof selfWarnTabId === 'function') ? selfWarnTabId() : ''
            };
            GM_setValue(SELF_WARN_LATER_KEY + sp, JSON.stringify(registo));
            // Espelho partilhado: outra aba vê logo este adiamento.
            zoeMirrorSet(SELF_WARN_LATER_KEY + sp, registo);
        } catch(e) {}
    }

    // Um adiamento é feito num separador: vale nesse separador (e volta lá
    // depois do prazo). Noutra aba não esconde o aviso — o aviso muda para a
    // aba que o utilizador está a ver (syncSelfWarnAtiva_).
    // qualquerAba=true lê o adiamento de qualquer separador (só a sincronização
    // entre abas usa isto; o resto continua a respeitar o separador).
    function getSelfWarnLater(sport, qualquerAba) {
        try {
            const sp = sport || detectCurrentSport();
            const chave = SELF_WARN_LATER_KEY + sp;
            const raw = GM_getValue(chave, 'null');
            let espelho = null;
            try { const lv = localStorage.getItem(chave); espelho = lv ? JSON.parse(lv) : null; } catch(e) { espelho = null; }
            // GM + espelho: o adiamento mais recente (de qualquer aba) manda.
            let d = (typeof raw === 'string') ? JSON.parse(raw) : raw;
            if (!d) d = espelho;
            else if (espelho) {
                const tg = Number(d.ts || 0), te = Number(espelho.ts || 0);
                if (te > tg || (te === tg && Number(espelho.until || 0) > Number(d.until || 0))) d = espelho;
            }
            if (!d || !d.until) return null;
            // Adiamentos para mais de 24h (ou já muito antigos) pertencem a
            // outra jornada: não valem.
            const until = Number(d.until);
            if (until - Date.now() > 24 * 3600000) return null;
            if (Date.now() - until > 24 * 3600000) return null;
            const meu = (typeof selfWarnTabId === 'function') ? selfWarnTabId() : '';
            if (!qualquerAba && d.tab && meu && String(d.tab) !== String(meu)) return null;
            return d;
        } catch(e) { return null; }
    }

    function clearSelfWarnLater(sport) {
        try {
            const chave = SELF_WARN_LATER_KEY + (sport || detectCurrentSport());
            GM_setValue(chave, 'null');
            zoeMirrorSet(chave, null);
        } catch(e) {}
    }

    // Últimos valores escolhidos em "Avisa-me mais tarde" (horas e minutos).
    // Ficam guardados por desporto e são repostos na próxima vez que a modal
    // aparecer — na mesma jornada ou numa jornada seguinte. Antes os campos
    // voltavam sempre a "1" e "0", obrigando a reescrever a escolha.
    const SELF_WARN_DEFER_PREF_KEY = 'zoe_selfwarn_deferpref_';
    const SELF_WARN_DEFER_PREF_DEFAULT = { hours: 1, minutes: 0 };

    function saveSelfWarnDeferPref(sport, hours, minutes) {
        try {
            const sp = sport || detectCurrentSport();
            const h = Math.min(24, Math.max(0, parseInt(hours, 10) || 0));
            const m = Math.min(59, Math.max(0, parseInt(minutes, 10) || 0));
            GM_setValue(SELF_WARN_DEFER_PREF_KEY + sp, JSON.stringify({ hours: h, minutes: m, ts: Date.now() }));
        } catch(e) {}
    }

    function getSelfWarnDeferPref(sport) {
        try {
            const sp = sport || detectCurrentSport();
            const raw = GM_getValue(SELF_WARN_DEFER_PREF_KEY + sp, 'null');
            const d = (typeof raw === 'string') ? JSON.parse(raw) : raw;
            if (!d) return { hours: SELF_WARN_DEFER_PREF_DEFAULT.hours, minutes: SELF_WARN_DEFER_PREF_DEFAULT.minutes };
            const h = parseInt(d.hours, 10);
            const m = parseInt(d.minutes, 10);
            return {
                hours: isFinite(h) ? Math.min(24, Math.max(0, h)) : SELF_WARN_DEFER_PREF_DEFAULT.hours,
                minutes: isFinite(m) ? Math.min(59, Math.max(0, m)) : SELF_WARN_DEFER_PREF_DEFAULT.minutes
            };
        } catch(e) {
            return { hours: SELF_WARN_DEFER_PREF_DEFAULT.hours, minutes: SELF_WARN_DEFER_PREF_DEFAULT.minutes };
        }
    }

    // Aviso do próprio que estava no ecrã quando a página foi recarregada (ou
    // quando o utilizador mudou de página). Fica guardado com o contexto da
    // modal — jornada, federação, rival e adversário — para voltar a aparecer
    // logo no arranque, sem esperar que o Lembrete do Desafio corra outra vez.
    // Sai quando o utilizador responde (OK, ✕, clique fora, abrir o desafio,
    // adiar) e quando o LD já o vê desafiado.
    const SELF_WARN_PENDING_KEY = 'zoe_selfwarn_pending_';

    function saveSelfWarnPending(sport, data) {
        try {
            const sp = sport || detectCurrentSport();
            const round = (data && data.round !== undefined && data.round !== null) ? String(data.round) : '';
            if (!round) {
                GM_setValue(SELF_WARN_PENDING_KEY + sp, 'null');
                return;
            }
            GM_setValue(SELF_WARN_PENDING_KEY + sp, JSON.stringify({
                round: round,
                fedName: String((data && data.fedName) || ''),
                rivalName: String((data && data.rivalName) || ''),
                opponentName: String((data && data.opponentName) || ''),
                ts: Date.now()
            }));
        } catch(e) {}
    }

    function getSelfWarnPending(sport) {
        try {
            const sp = sport || detectCurrentSport();
            const raw = GM_getValue(SELF_WARN_PENDING_KEY + sp, 'null');
            const d = (typeof raw === 'string') ? JSON.parse(raw) : raw;
            if (!d || !d.round) return null;
            // O contexto fica guardado até ao fim da jornada (uma jornada pode
            // ocupar 2 dias). Mais de 48h é de outra jornada: não vale.
            if (d.ts && Date.now() - Number(d.ts) > 48 * 3600000) return null;
            return d;
        } catch(e) { return null; }
    }

    function clearSelfWarnPending(sport) {
        try { GM_setValue(SELF_WARN_PENDING_KEY + (sport || detectCurrentSport()), 'null'); } catch(e) {}
    }

    // --- Aviso do próprio desafio: um separador de cada vez ---
    //
    // O aviso vermelho do próprio desafio não pode aparecer em duas abas do
    // ManagerZone ao mesmo tempo. Cada separador tem uma identidade própria
    // (sessionStorage: sobrevive a recargas da aba e não é partilhada com as
    // outras) e um registo em localStorage guarda a hora do último foco de cada
    // um. A aba dona do aviso é a que o utilizador está a ver; se nenhuma estiver
    // em foco (outra janela/app), é a última aba activa do ManagerZone. Mudar de
    // aba leva o aviso para a aba nova e fecha-o na anterior.
    const SELF_WARN_TABS_KEY = 'zoe_selfwarn_tabs';
    const SELF_WARN_TAB_ID_KEY = 'zoe_selfwarn_tabid';
    const SELF_WARN_TABS_TTL = 30 * 60000; // sem heartbeat há 30 min: aba fechada

    function selfWarnTabId() {
        try {
            let id = sessionStorage.getItem(SELF_WARN_TAB_ID_KEY);
            if (!id) {
                id = 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
                sessionStorage.setItem(SELF_WARN_TAB_ID_KEY, id);
            }
            return id;
        } catch(e) {
            try {
                if (!window.__zoeSelfWarnTabId) {
                    window.__zoeSelfWarnTabId = 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
                }
                return window.__zoeSelfWarnTabId;
            } catch(err) {
                return 't' + Date.now().toString(36);
            }
        }
    }

    function selfWarnTabsRead() {
        try {
            const raw = localStorage.getItem(SELF_WARN_TABS_KEY);
            const d = raw ? JSON.parse(raw) : null;
            return (d && typeof d === 'object' && !Array.isArray(d)) ? d : {};
        } catch(e) { return {}; }
    }

    // Registo de um separador vivo: seen (heartbeat) diz que a aba ainda existe;
    // ts é a hora do último foco (a última aba activa).
    function selfWarnTabsTouch(id, focused) {
        try {
            const tabs = selfWarnTabsRead();
            const agora = Date.now();
            Object.keys(tabs).forEach(function(k) {
                const e = tabs[k] || {};
                if (!e.seen || agora - Number(e.seen) > SELF_WARN_TABS_TTL) delete tabs[k];
            });
            const eu = tabs[id] || {};
            eu.seen = agora;
            if (focused) eu.ts = agora;
            else if (eu.ts === undefined) eu.ts = 0;
            tabs[id] = eu;
            localStorage.setItem(SELF_WARN_TABS_KEY, JSON.stringify(tabs));
        } catch(e) {}
    }

    function selfWarnTabsRemove(id) {
        try {
            const tabs = selfWarnTabsRead();
            if (!tabs[id]) return;
            delete tabs[id];
            localStorage.setItem(SELF_WARN_TABS_KEY, JSON.stringify(tabs));
        } catch(e) {}
    }

    function selfWarnTabIsOwner() {
        try { if (typeof localStorage === 'undefined') return true; } catch(e) { return true; }
        const eu = selfWarnTabId();
        let foc = false;
        try { foc = !!(document.hasFocus && document.hasFocus()); } catch(e) {}
        // A aba em foco é sempre a dona: só uma aba tem foco de cada vez, e é
        // esta que o utilizador está a ver.
        if (foc) {
            const tabsFoco = selfWarnTabsRead();
            if (!tabsFoco[eu]) selfWarnTabsTouch(eu, true);
            return true;
        }
        const tabs = selfWarnTabsRead();
        const agora = Date.now();
        let melhor = '', melhorTs = -1, melhorSeen = -1;
        Object.keys(tabs).forEach(function(k) {
            const e = tabs[k] || {};
            if (!e.seen || agora - Number(e.seen) > SELF_WARN_TABS_TTL) return;
            const ts = Number(e.ts || 0);
            const seen = Number(e.seen || 0);
            if (ts > melhorTs || (ts === melhorTs && seen > melhorSeen)) {
                melhor = k; melhorTs = ts; melhorSeen = seen;
            }
        });
        // Sem registo (primeira aba, localStorage indisponível): esta aba manda.
        if (!melhor) return true;
        return melhor === eu;
    }

    // Este separador deixou de ser o activo: fechar o aviso aberto e permitir
    // que volte a aparecer quando o utilizador regressar a esta aba.
    function closeSelfWarnForTabSwitch(sport) {
        try {
            const aberto = document.querySelector('#zoe-self-challenge-warn');
            if (aberto) {
                aberto.remove();
                console.log('ZOE AutoMsg: aviso vermelho fechado — o separador activo é outro');
            }
        } catch(e) {}
        try { window.__zoeSelfWarnShownRounds = {}; } catch(e) {}
        try {
            window.__zoeSelfWarnLaterTimers = window.__zoeSelfWarnLaterTimers || {};
            Object.keys(window.__zoeSelfWarnLaterTimers).forEach(function(k) {
                clearTimeout(window.__zoeSelfWarnLaterTimers[k]);
                delete window.__zoeSelfWarnLaterTimers[k];
            });
        } catch(e) {}
    }

    // Aviso a retomar nesta aba quando passa a ser a activa: um pendente volta a
    // aparecer; um adiamento guardado nesta aba que chegou ao prazo; e um
    // adiamento feito noutro separador muda para esta aba, em vez de ficar
    // escondido numa aba que o utilizador já não está a ver.
    function syncSelfWarnAtiva_(sp) {
        const dono = selfWarnTabIsOwner();
        window.__zoeSelfWarnWasOwner = dono;
        if (!dono) {
            closeSelfWarnForTabSwitch(sp);
            return;
        }
        const pend = getSelfWarnPending(sp);
        if (pend && !selfWarnAcked(sp, pend.round)) {
            // Se o pendente ainda está adiado nesta aba, resumeSelfWarnPending
            // devolve false: cair para o temporizador do adiamento (que abre
            // quando o prazo chegar), em vez de ficar parado no pendente.
            if (resumeSelfWarnPending(sp)) return;
        }
        if (resumeSelfWarnLater(sp)) return;
        const outro = getSelfWarnLater(sp, true);
        if (!outro || !outro.round) return;
        const tabId = selfWarnTabId();
        if (!outro.tab || String(outro.tab) === String(tabId)) return;
        if (selfWarnAcked(sp, outro.round)) return;
        const marcador = 'zoe_selfwarn_moved_' + sp;
        const assinatura = String(outro.round) + '@' + String(outro.until || '');
        let feito = '';
        try { feito = sessionStorage.getItem(marcador) || ''; } catch(e) {}
        if (feito === assinatura) return;
        try { sessionStorage.setItem(marcador, assinatura); } catch(e) {}
        console.log('ZOE AutoMsg: aviso vermelho adiado noutro separador — passa para esta aba (jornada #' + outro.round + ')');
        saveSelfWarnPending(sp, {
            round: outro.round,
            fedName: outro.fedName,
            rivalName: outro.rivalName,
            opponentName: outro.opponentName
        });
        resumeSelfWarnPending(sp);
    }

    function syncSelfWarnActiveTab(sp) {
        selfWarnTabsTouch(selfWarnTabId(), true);
        syncSelfWarnAtiva_(sp);
    }

    function installSelfWarnTabSync(sport) {
        const sp = sport || detectCurrentSport();
        const id = selfWarnTabId();
        let focado = false;
        try { focado = !!(document.hasFocus && document.hasFocus()); } catch(e) {}
        selfWarnTabsTouch(id, focado);
        const aoFocar = function() { try { syncSelfWarnActiveTab(sp); } catch(e) {} };
        const aoMudarVisibilidade = function() {
            try { if (document.visibilityState === 'visible') syncSelfWarnActiveTab(sp); } catch(e) {}
        };
        // Outra aba passou a activa (gravou o foco no registo): esta fecha o
        // aviso sem esperar. A verificação periódica é o resguardo, caso o evento
        // de storage não chegue.
        // Só reagir quando a dona muda: o heartbeat de cada aba grava o
        // registo com frequência, e reagir a todas as gravações fazia a aba
        // dona ir à rede confirmar o desafio com intervalos de minutos.
        const aoRegisto = function(e) {
            if (e && e.key && e.key !== SELF_WARN_TABS_KEY) return;
            try {
                const dono = selfWarnTabIsOwner();
                const era = window.__zoeSelfWarnWasOwner;
                window.__zoeSelfWarnWasOwner = dono;
                if (!dono) { closeSelfWarnForTabSwitch(sp); return; }
                if (era === false) syncSelfWarnAtiva_(sp);
            } catch(err) {}
        };
        try { window.addEventListener('focus', aoFocar); } catch(e) {}
        try { document.addEventListener('visibilitychange', aoMudarVisibilidade); } catch(e) {}
        try { window.addEventListener('storage', aoRegisto); } catch(e) {}
        try {
            window.addEventListener('pagehide', function() { selfWarnTabsRemove(id); });
        } catch(e) {}
        try {
            if (window.__zoeSelfWarnTabHeartbeat) clearInterval(window.__zoeSelfWarnTabHeartbeat);
            window.__zoeSelfWarnTabHeartbeat = setInterval(function() {
                selfWarnTabsTouch(id, false);
            }, 60000);
        } catch(e) {}
        try {
            if (window.__zoeSelfWarnTabWatch) clearInterval(window.__zoeSelfWarnTabWatch);
            window.__zoeSelfWarnTabWatch = setInterval(function() {
                try {
                    if (selfWarnTabIsOwner()) return;
                    if (document.querySelector('#zoe-self-challenge-warn')) closeSelfWarnForTabSwitch(sp);
                } catch(e) {}
            }, 2000);
        } catch(e) {}
    }

    // Retoma, no arranque, o aviso que estava aberto. Independente do Lembrete
    // do Desafio: recarregar a página (ou mudar de página) mostra-o logo.
    function resumeSelfWarnPending(sport) {
        const sp = sport || detectCurrentSport();
        // Só a aba activa abre o aviso: as outras não vão à rede nem mostram a
        // modal em segundo plano (ver installSelfWarnTabSync).
        if (typeof selfWarnTabIsOwner === 'function' && !selfWarnTabIsOwner()) {
            return true;
        }
        const pend = getSelfWarnPending(sp);
        if (!pend) return false;
        if (selfWarnAcked(sp, pend.round)) {
            clearSelfWarnPending(sp);
            console.log('ZOE AutoMsg: aviso vermelho pendente — jornada #' + pend.round + ' já dispensada, não retoma');
            return false;
        }
        // Um "avisa-me daqui a X" manda: o resumeSelfWarnLater trata do prazo.
        if (getSelfWarnLater(sp)) {
            console.log('ZOE AutoMsg: aviso vermelho pendente — há um adiamento activo, espera por ele');
            return false;
        }
        // Calendário em cache de outra jornada → o aviso guardado é antigo.
        let cachedRound = '';
        try {
            const cal = JSON.parse(GM_getValue('zoe_schedule_' + sp, 'null'));
            if (cal && cal.round !== undefined && cal.round !== null) cachedRound = String(cal.round);
        } catch(e) {}
        if (cachedRound && cachedRound !== String(pend.round)) {
            clearSelfWarnPending(sp);
            console.log('ZOE AutoMsg: aviso vermelho pendente — era da jornada #' + pend.round + ', já vamos na #' + cachedRound + ', não retoma');
            return false;
        }
        if (typeof document === 'undefined' || !document.body) return false;
        // O próprio pode ter feito o desafio DEPOIS de o aviso ter ficado
        // guardado (✕ e clique fora guardam o pendente). Antes de voltar a
        // mostrá-lo, ir ao confronto atual como o Lembrete do Desafio faz: se o
        // próprio já não estiver em falta, já desafiou e o aviso não retoma.
        const mostrarPendente = function() {
            if (typeof document === 'undefined' || !document.body) return;
            console.log('ZOE AutoMsg: aviso vermelho pendente — volta a aparecer agora (jornada #' + pend.round + ')');
            showSelfNotChallengedModal(sp, pend.fedName, pend.rivalName, pend.round, pend.opponentName);
        };
        const jaDesafiouPendente = function() {
            clearSelfWarnPending(sp);
            clearSelfWarnLater(sp);
            saveSelfWarnAck(sp, pend.round);
            console.log('ZOE AutoMsg: aviso vermelho pendente — o próprio já desafiou nesta jornada, não retoma');
        };
        const confirmarPendente = (typeof fetchSelfChallengeDone === 'function') ? fetchSelfChallengeDone(sp, pend.round) : null;
        if (!confirmarPendente || typeof confirmarPendente.then !== 'function') {
            if (confirmarPendente === true) { jaDesafiouPendente(); return true; }
            mostrarPendente();
            return true;
        }
        confirmarPendente.then(function(done) {
            if (done === true) { jaDesafiouPendente(); return; }
            mostrarPendente();
        }).catch(function(e) {
            console.log('ZOE AutoMsg: aviso vermelho pendente — erro ao confirmar o desafio do próprio, a retomar como antes: ' +
                (e && e.message ? e.message : e));
            mostrarPendente();
        });
        return true;
    }

    // Retoma um adiamento guardado (refresh da página, separador reaberto).
    // Corre no arranque e é completamente independente do Lembrete do Desafio.
    function resumeSelfWarnLater(sport) {
        const sp = sport || detectCurrentSport();
        const pend = getSelfWarnLater(sp);
        if (!pend) return false;
        const round = pend.round;
        if (round && selfWarnAcked(sp, round)) {
            clearSelfWarnLater(sp);
            console.log('ZOE AutoMsg: aviso vermelho adiado — jornada #' + round + ' já dispensada, não retoma');
            return false;
        }
        const guardKey = String(sp) + '#' + String(round || '');
        const restante = Number(pend.until) - Date.now();
        const abrir = function() {
            // Outro separador é o activo: não abrir o aviso em segundo plano.
            // O adiamento fica e esta aba retoma-o quando for a activa.
            if (typeof selfWarnTabIsOwner === 'function' && !selfWarnTabIsOwner()) {
                console.log('ZOE AutoMsg: aviso vermelho adiado — outro separador é o activo, não abre aqui');
                return;
            }
            window.__zoeSelfWarnLaterTimers = window.__zoeSelfWarnLaterTimers || {};
            delete window.__zoeSelfWarnLaterTimers[guardKey];
            // O adiamento só é apagado quando o aviso voltar a aparecer (ou o
            // desafio estiver confirmado): se esta aba deixar de ser a dona
            // durante a confirmação, o adiamento fica guardado e a sync
            // retoma-o quando a aba voltar a ser a activa — não se perde.
            window.__zoeSelfWarnShownRounds = window.__zoeSelfWarnShownRounds || {};
            window.__zoeSelfWarnShownRounds[guardKey] = false;
            console.log('ZOE AutoMsg: aviso vermelho retomado (adiado até ' + new Date(Number(pend.until)).toLocaleString() + ')');
            // Mesma verificação do Lembrete do Desafio: antes de abrir, ver no
            // confronto atual se o próprio já desafiou (o adiamento não pode
            // trazer o aviso de volta depois de o desafio estar feito).
            const mostrarAdiado = function() {
                if (typeof selfWarnTabIsOwner === 'function' && !selfWarnTabIsOwner()) {
                    console.log('ZOE AutoMsg: aviso vermelho adiado — outro separador é o activo, não abre aqui');
                    return;
                }
                clearSelfWarnLater(sp);
                showSelfNotChallengedModal(sp, pend.fedName, pend.rivalName, round, pend.opponentName);
            };
            const jaDesafiouAdiado = function() {
                clearSelfWarnLater(sp);
                saveSelfWarnAck(sp, round);
                console.log('ZOE AutoMsg: aviso vermelho — o próprio já desafiou, não volta depois do adiamento');
            };
            const confirmarAdiado = (typeof fetchSelfChallengeDone === 'function') ? fetchSelfChallengeDone(sp, round) : null;
            if (!confirmarAdiado || typeof confirmarAdiado.then !== 'function') {
                if (confirmarAdiado === true) jaDesafiouAdiado();
                else mostrarAdiado();
                return;
            }
            confirmarAdiado.then(function(done) {
                if (done === true) { jaDesafiouAdiado(); return; }
                mostrarAdiado();
            }).catch(function() {
                mostrarAdiado();
            });
        };
        window.__zoeSelfWarnLaterTimers = window.__zoeSelfWarnLaterTimers || {};
        if (window.__zoeSelfWarnLaterTimers[guardKey]) clearTimeout(window.__zoeSelfWarnLaterTimers[guardKey]);
        if (restante <= 0) { abrir(); return true; }
        window.__zoeSelfWarnLaterTimers[guardKey] = setTimeout(abrir, restante);
        console.log('ZOE AutoMsg: aviso vermelho adiado — volta daqui a ' + Math.round(restante / 1000) + 's (independente do LD)');
        return true;
    }

    function clearSelfWarnLaterTimer(guardKey) {
        try {
            window.__zoeSelfWarnLaterTimers = window.__zoeSelfWarnLaterTimers || {};
            if (window.__zoeSelfWarnLaterTimers[guardKey]) {
                clearTimeout(window.__zoeSelfWarnLaterTimers[guardKey]);
                delete window.__zoeSelfWarnLaterTimers[guardKey];
            }
        } catch(e) {}
    }

    // O próprio utilizador também joga: se ainda não desafiou, é ele que precisa
    // do aviso. "played" vem das contagens de challenges--name da página do
    // Clash (o mesmo critério que decide quem entra no Lembrete do Desafio).
    function getSelfChallengeStatus_(members) {
        try {
            const selfUser = (typeof detectCurrentUser === 'function' && detectCurrentUser()) || '';
            if (!selfUser || !members || !Array.isArray(members.all)) return null;
            const selfKey = normalizeManagerName_(selfUser);
            const me = members.all.find(m => normalizeManagerName_(m.name) === selfKey);
            if (!me) {
                console.log('ZOE AutoMsg: aviso vermelho — utilizador do script (' + selfUser + ') não encontrado na lista de membros da federação');
                return null;
            }
            return { name: me.name, played: !!me.played, playedCount: me.playedCount || 0 };
        } catch(e) {
            console.log('ZOE AutoMsg: aviso vermelho — erro a determinar o desafio do próprio: ' + (e && e.message ? e.message : e));
            return null;
        }
    }

    // Confirmação do desafio do próprio pela MESMA via do Lembrete do Desafio:
    // ir ao confronto atual da federação (o calendário e a página do Clash, com
    // os challenges--name) e ver se o nosso manager ainda está em falta. Se não
    // estiver, já fez o desafio desta jornada. O username é sempre o detetado na
    // sessão (detectCurrentUser) — o script é partilhado por outros managers,
    // por isso não pode haver um nome fixo. Devolve true (já desafiou), false
    // (ainda não desafiou) ou null (não foi possível confirmar).
    async function fetchSelfChallengeDone(sport, round) {
        const sp = sport || detectCurrentSport();
        try {
            const nextRound = await fetchCurrentRoundData(sp);
            if (!nextRound || nextRound.round === undefined || nextRound.round === null) {
                console.log('ZOE AutoMsg: aviso vermelho — sem dados da jornada, não confirma o desafio do próprio');
                return null;
            }
            const roundTxt = (round === undefined || round === null) ? '' : String(round).trim();
            if (roundTxt && String(nextRound.round).trim() !== roundTxt) {
                console.log('ZOE AutoMsg: aviso vermelho — o confronto atual é da jornada #' + nextRound.round +
                    ' e o aviso é da #' + roundTxt + ', não confirma');
                return null;
            }
            const failure = {};
            const members = await fetchClashMissingManagers(sp, nextRound, failure);
            if (!members || !Array.isArray(members.all) || !members.all.length) {
                console.log('ZOE AutoMsg: aviso vermelho — o confronto atual não devolveu a lista de membros' +
                    (failure.reason ? ' (' + failure.reason + ')' : '') + ', não confirma');
                return null;
            }
            // A página do Clash pode ser a da jornada anterior (sem cid, entre
            // jornadas): as contagens são dessa jornada e podem dizer que já
            // desafiou quem ainda não desafiou nesta. Nesse caso não confirma
            // nada — devolver null mostra o aviso, em vez de o dispensar.
            if (members.clashRoundMismatch) {
                console.log('ZOE AutoMsg: aviso vermelho — a página do Clash é de outra jornada (rival da página ' +
                    (members.clashPageRivalId || '?') + ', rival da jornada ' + (members.expectedRivalId || '?') + '), não confirma o desafio do próprio');
                return null;
            }
            const status = getSelfChallengeStatus_(members);
            if (!status) return null;
            console.log('ZOE AutoMsg: aviso vermelho — o confronto atual diz que ' + status.name + ' ' +
                (status.played ? 'já fez o desafio (' + status.playedCount + ')' : 'ainda não desafiou'));
            return !!status.played;
        } catch(e) {
            console.log('ZOE AutoMsg: aviso vermelho — erro a confirmar o desafio do próprio: ' + (e && e.message ? e.message : e));
            return null;
        }
    }

    // Registo na folha de logs (ZOE_LOGS_TEST) da opção escolhida no aviso
    // vermelho do próprio: OK, ✕, clique fora, abrir o desafio e adiar X horas.
    // Vai como 'clashLog' (uma linha por clique) e NÃO mexe na aba Sync — a aba
    // Sync é estado por federação, não um registo de acontecimentos.
    // kind: 'ok' | 'x' | 'fora' | 'agora' | 'adiar'.
    function selfWarnLogPayload(sport, fedName, round, kind, extra) {
        const sp = sport || detectCurrentSport();
        const fedId = (getFedIdStorage()[sp] || getOurFedId() || '');
        const roundTxt = (round === undefined || round === null) ? '' : String(round);
        // Época da jornada: o log do LD escreve "Jornada 5 (100.2)" e o do aviso
        // do próprio tem de ficar igual. Vem do calendário já em cache (leitura
        // local, sem rede) e só quando é a mesma jornada.
        let season = '';
        try {
            const cal = JSON.parse(GM_getValue('zoe_schedule_' + sp, 'null'));
            if (cal && cal.season && (roundTxt === '' || String(cal.round) === roundTxt)) season = String(cal.season);
        } catch(e) {}
        return {
            version: SCRIPT_VERSION,
            timestamp: new Date().toISOString(),
            username: (typeof detectCurrentUser === 'function' ? (detectCurrentUser() || '') : ''),
            sport: sp,
            ourId: fedId,
            rivalId: null,
            fedName: fedName || '',
            // O aviso do próprio nasce do Lembrete do Desafio automático: na
            // folha, "Envio Automático" fica "Sim" (era "Não", que parecia
            // um envio manual).
            autoRun: true,
            trigger: 'self-warn',
            outcome: 'self-warn-' + String(kind || ''),
            round: roundTxt,
            season: season,
            pageInfo: { round: roundTxt, season: season, division: '', rival: '' },
            language: (typeof getLanguage === 'function' ? getLanguage() : ''),
            image: { generated: false, plain: false, stats: false, urlPlain: null, urlStats: null },
            guestbookPosted: null,
            chat: { status: 'not-attempted' },
            autoMessage: {
                attempted: false, status: 'not-attempted', round: roundTxt, season: season,
                total: 0, sent: 0, failed: 0, successNames: [], failNames: [], failures: [],
                partialSend: false, fromAuto: false, selectedUids: null, error: null, msgBody: ''
            },
            failures: [],
            failureSummary: '',
            error: null,
            selfWarn: {
                kind: String(kind || ''),
                hours: Number(extra && extra.hours) || 0,
                minutes: Number(extra && extra.minutes) || 0,
                until: (extra && extra.until) || '',
                // Os três campos da modal e a fonte de cada um.
                fields: (typeof window !== 'undefined' && window.__zoeSelfWarnDiag) ? window.__zoeSelfWarnDiag : null
            },
            durationMs: ''
        };
    }

    function postSelfWarnDecision(sport, fedName, round, kind, extra) {
        try {
            const payload = selfWarnLogPayload(sport, fedName, round, kind, extra);
            const atraso = (payload.selfWarn.hours || payload.selfWarn.minutes)
                ? ' (' + payload.selfWarn.hours + 'h ' + payload.selfWarn.minutes + 'm, volta a ' + payload.selfWarn.until + ')'
                : '';
            console.log('ZOE Log: aviso do próprio — opção "' + kind + '"' + atraso + ' a enviar para a folha de logs');
            void sendClashDiagnosticLog(payload);
        } catch(e) {
            console.log('ZOE AutoMsg: aviso vermelho — não foi possível registar na folha de logs: ' + (e && e.message ? e.message : e));
        }
    }

    // Modal vermelha: aviso de que o utilizador do script ainda não desafiou o
    // adversário da federação. Aparece depois do envio do Lembrete do Desafio aos
    // restantes managers e, quando não há ninguém para avisar (já todos
    // desafiaram), no horário programado do lembrete. Uma vez por jornada.
    // Botões: "ver o desafio agora" (abre ?p=federations&sub=clash), "avisa-me
    // mais tarde" (campo de horas escolhido pelo utilizador) e OK (só fechar).
    function showSelfNotChallengedModal(sport, fedName, rivalName, round, opponentName) {
        const doc = document;
        // Última escolha de "Avisa-me mais tarde" (por desporto). A modal
        // reaparece já com os valores que o utilizador usou da última vez.
        const deferPref = getSelfWarnDeferPref(sport);
        const guardKey = String(sport) + '#' + String(round === undefined || round === null ? '' : round);
        // O aviso do próprio só pode estar num separador de cada vez: no que o
        // utilizador está a ver (ou no último activo, se nenhum estiver em foco).
        // Sem isto, todas as abas do ManagerZone abertas abriam a modal.
        if (typeof selfWarnTabIsOwner === 'function' && !selfWarnTabIsOwner()) {
            console.log('ZOE AutoMsg: aviso vermelho — o separador activo é outro, não abre nesta aba (' + guardKey + ')');
            return;
        }
        window.__zoeSelfWarnShownRounds = window.__zoeSelfWarnShownRounds || {};
        if (window.__zoeSelfWarnShownRounds[guardKey] || selfWarnAcked(sport, round)) {
            console.log('ZOE AutoMsg: aviso vermelho já mostrado/dispensado nesta jornada (' + guardKey + ')');
            return;
        }
        // Um "avisa-me daqui a X" manda sobre qualquer pedido para mostrar o
        // aviso nesta jornada: o Lembrete do Desafio a correr (e a ser adiado),
        // um refresh ou um reagendamento não podem antecipar o prazo que o
        // utilizador escolheu. Os caminhos que abrem o aviso no fim do prazo
        // limpam primeiro o adiamento (resumeSelfWarnLater e o temporizador do
        // botão "Avisar"), por isso não ficam bloqueados aqui.
        const pendLater = getSelfWarnLater(sport);
        const sameLaterRound = pendLater && (!round || !pendLater.round || String(pendLater.round) === String(round));
        if (sameLaterRound && Number(pendLater.until) > Date.now()) {
            console.log('ZOE AutoMsg: aviso vermelho pedido mas adiado pelo utilizador até ' +
                new Date(Number(pendLater.until)).toLocaleString() + ' — não antecipa');
            return;
        }
        // Um segundo aviso por cima do primeiro roubava o foco ao campo das
        // horas enquanto o utilizador escrevia: nunca empilhar modais.
        if (doc.getElementById('zoe-self-challenge-warn')) {
            console.log('ZOE AutoMsg: aviso vermelho já está aberto, não duplica');
            return;
        }
        window.__zoeSelfWarnShownRounds[guardKey] = true;
        // Contexto guardado: recarregar a página (ou mudar de página) com o
        // aviso aberto volta a mostrá-lo logo no arranque (resumeSelfWarnPending).
        saveSelfWarnPending(sport, { round: round, fedName: fedName, rivalName: rivalName, opponentName: opponentName });
        const accent = '#f44336';
        const esc = (n) => String(n || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
        const fed = fedName ? esc(fedName) : '—';
        const rival = rivalName ? esc(rivalName) : '—';
        const opponent = opponentName ? esc(opponentName) : '—';
        const overlay = doc.createElement('div');
        overlay.id = 'zoe-self-challenge-warn';
        overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;z-index:10000004;background:rgba(0,0,0,0.6);display:flex;align-items:center;justify-content:center';
        const modal = doc.createElement('div');
        // Largura automática: a modal cresce com o texto (as linhas da federação
        // e do adversário não quebram) em vez de partir "PORTUGAL" para a linha
        // de baixo. O limite é o ecrã, para não sair do campo de visão.
        modal.style.cssText = 'background:#1a1a2e;border:2px solid ' + accent + ';border-radius:10px;padding:16px 12px;font-family:Arial,sans-serif;color:#eee;font-size:13px;width:auto;max-width:96vw;box-sizing:border-box;max-height:80vh;overflow-y:auto;overflow-x:auto;box-shadow:0 4px 24px rgba(0,0,0,0.7)';
        let html = '<div style="display:flex;align-items:center;margin-bottom:12px;position:relative"><b style="font-size:14px;color:' + accent + ';width:100%;text-align:center">' + t('selfChallengeTitle') + '</b><span id="zoe-self-warn-x" style="cursor:pointer;font-size:16px;color:#999;position:absolute;right:0;top:0">&times;</span></div>';
        html += '<div style="margin-bottom:12px;line-height:1.5;color:#eee;text-align:center">' + t('selfChallengeBody') + '</div>';
        html += '<div style="background:#16213e;border:1px solid ' + accent + ';border-radius:6px;padding:8px 10px;margin-bottom:14px;line-height:1.5;text-align:center">';
        // Rótulo numa linha e o nome na linha de baixo, com um espaço entre
        // grupos. É a forma que cabe no telemóvel: "A nossa federação: NOME
        // COMPRIDO" na mesma linha não tem largura e a modal cortava o texto.
        html += '<div style="color:#999;font-size:11px">' + t('selfChallengeFedLabel') + '</div>';
        html += '<div style="margin-bottom:8px"><b>' + fed + '</b></div>';
        html += '<div style="color:#999;font-size:11px">' + t('selfChallengeRivalLabel') + '</div>';
        html += '<div style="margin-bottom:8px"><b>' + rival + '</b></div>';
        html += '<div style="color:#999;font-size:11px">' + t('selfChallengeOpponentLabel') + '</div>';
        html += '<div><b>' + opponent + '</b></div>';
        html += '</div>';
        // Página do confronto da federação: é lá que se faz o desafio.
        const clashUrl = 'https://www.managerzone.com/?p=federations&sub=clash' + (sport ? '&changesport=' + encodeURIComponent(sport) : '');
        const btnBase = 'border:none;padding:8px 12px;border-radius:4px;cursor:pointer;font-size:12px;font-family:Arial,sans-serif';
        html += '<div style="display:flex;flex-direction:column;gap:8px">';
        html += '<button id="zoe-self-warn-now" style="' + btnBase + ';background:' + accent + ';color:#fff;font-weight:bold">' + t('selfChallengeNow') + '</button>';
        html += '<div style="display:flex;gap:8px">';
        html += '<button id="zoe-self-warn-later" style="' + btnBase + ';flex:1;background:#16213e;color:' + accent + ';border:1px solid ' + accent + '">' + t('selfChallengeLater') + '</button>';
        html += '<button id="zoe-self-warn-ok" style="' + btnBase + ';flex:1;background:#2a2a45;color:#ccc">' + t('selfChallengeOk') + '</button>';
        html += '</div>';
        // A frase fica numa só linha ("Avisa-me daqui a 1 horas e 0 minutos.")
        // e o botão "Avisar" passa para baixo dela: no telemóvel o flex com
        // quebra partia a frase a meio ("... e" / "0 minutos."). Para a frase
        // caber em ecrãs estreitos sem partir, a letra e os campos encolhem um
        // pouco abaixo dos 480px de largura.
        html += '<style>@media (max-width:480px){#zoe-self-warn-later-line{font-size:11px;gap:3px}#zoe-self-warn-later-line input{width:36px;padding:3px 4px}}</style>';
        html += '<div id="zoe-self-warn-later-box" style="display:none;background:#16213e;border:1px solid #555;border-radius:6px;padding:8px 10px;flex-direction:column;align-items:stretch;gap:8px">';
        html += '<div id="zoe-self-warn-later-line" style="display:flex;flex-wrap:nowrap;align-items:center;justify-content:center;gap:4px;white-space:nowrap;font-size:12px">';
        html += '<span style="color:#ccc">' + t('selfChallengeLaterHint') + '</span>';
        html += '<input id="zoe-self-warn-hours" type="text" inputmode="numeric" pattern="[0-9]*" maxlength="2" autocomplete="off" value="' + deferPref.hours + '" title="↑/↓" style="width:44px;padding:4px 6px;border:1px solid #555;border-radius:4px;background:#0f1626;color:#fff;font-size:12px;text-align:center">';
        html += '<span style="color:#ccc">' + t('selfChallengeHoursUnit') + '</span>';
        html += '<span style="color:#ccc">' + t('selfChallengeAnd') + '</span>';
        html += '<input id="zoe-self-warn-minutes" type="text" inputmode="numeric" pattern="[0-9]*" maxlength="2" autocomplete="off" value="' + deferPref.minutes + '" title="↑/↓" style="width:44px;padding:4px 6px;border:1px solid #555;border-radius:4px;background:#0f1626;color:#fff;font-size:12px;text-align:center">';
        html += '<span style="color:#ccc">' + t('selfChallengeMinutesUnit') + '.</span>';
        html += '</div>';
        html += '<button id="zoe-self-warn-later-confirm" style="' + btnBase + ';background:' + accent + ';color:#fff;padding:6px 12px;width:100%">' + t('selfChallengeLaterConfirm') + '</button>';
        html += '</div>';
        html += '</div>';
        modal.innerHTML = html;
        overlay.appendChild(modal);
        doc.body.appendChild(overlay);
        const close = () => overlay.remove();
        // Fechar por acção do utilizador. OK e "abrir o desafio" dispensam a
        // jornada (o aviso não volta); ✕ e clique fora são só fechar — o
        // utilizador pode ter tocado no ecrã sem querer — e por isso o aviso
        // volta a aparecer ao recarregar ou mudar de página (o pendente fica
        // guardado). Só deixar de voltar quando o próprio desafia (envio) ou
        // quando o lembrete é cancelado.
        // Cada opção fica registada no Sheets (aba Sync) antes de fechar; sem
        // "kind" só fecha (não usado hoje, mas evita registos duplicados).
        const dismiss = (kind) => {
            if (kind) postSelfWarnDecision(sport, fedName, round, kind);
            if (kind === 'fora' || kind === 'x') {
                saveSelfWarnPending(sport, { round: round, fedName: fedName, rivalName: rivalName, opponentName: opponentName });
                console.log('ZOE AutoMsg: aviso vermelho fechado sem dispensar a jornada — volta a aparecer ao recarregar/mudar de página');
            } else {
                saveSelfWarnAck(sport, round);
            }
            clearSelfWarnLaterTimer(guardKey);
            // Responder ao aviso cancela qualquer adiamento pendente.
            clearSelfWarnLater(sport);
            close();
        };
        overlay.querySelector('#zoe-self-warn-ok').onclick = () => dismiss('ok');
        overlay.querySelector('#zoe-self-warn-x').onclick = () => dismiss('x');
        overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) dismiss('fora'); });
        // "Quero fazer o desafio agora": leva o utilizador à página do Clash.
        overlay.querySelector('#zoe-self-warn-now').onclick = function() {
            console.log('ZOE AutoMsg: aviso vermelho — a abrir a página do Clash:', clashUrl);
            dismiss('agora');
            window.location.href = clashUrl;
        };
        // "Avisa-me mais tarde": mostra os campos das horas e dos minutos.
        const laterBox = overlay.querySelector('#zoe-self-warn-later-box');
        const hoursInput = overlay.querySelector('#zoe-self-warn-hours');
        const minutesInput = overlay.querySelector('#zoe-self-warn-minutes');
        // Campo de texto com teclado numérico (inputmode): com type="number"
        // alguns browsers/teclados limpavam o valor mal ele era escrito e a roda
        // do rato mudava-o sem querer. Aqui só entram dígitos, as setas ↑/↓
        // mudam o valor e o último valor escrito fica guardado, para ser reposto
        // se o campo for limpo por fora (ex.: refresh da página).
        let hoursTyped = '';
        let minutesTyped = '';
        const attachCounter = (input, max, getTyped, setTyped) => {
            const sanitize = () => {
                const digits = String(input.value || '').replace(/[^0-9]/g, '').slice(0, 2);
                if (digits !== input.value) input.value = digits;
                if (digits) setTyped(digits);
                return digits;
            };
            input.addEventListener('keydown', function(e) {
                e.stopPropagation();
                if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                    e.preventDefault();
                    const atual = parseInt(sanitize() || getTyped() || '0', 10) || 0;
                    let novo = atual + (e.key === 'ArrowUp' ? 1 : -1);
                    if (novo < 0) novo = 0;
                    if (novo > max) novo = max;
                    if (novo === atual) return;
                    input.value = String(novo);
                    setTyped(String(novo));
                    return;
                }
                if (e.key === 'Enter') {
                    e.preventDefault();
                    const confirmBtn = overlay.querySelector('#zoe-self-warn-later-confirm');
                    if (confirmBtn) confirmBtn.click();
                }
            });
            input.addEventListener('input', sanitize);
            input.addEventListener('change', sanitize);
            input.addEventListener('blur', sanitize);
            return sanitize;
        };
        const sanitizeHours = attachCounter(hoursInput, 24, () => hoursTyped, (v) => { hoursTyped = v; });
        const sanitizeMinutes = attachCounter(minutesInput, 59, () => minutesTyped, (v) => { minutesTyped = v; });
        const hoursWatch = setInterval(function() {
            if (!overlay.parentNode) { clearInterval(hoursWatch); return; }
            if (document.activeElement !== hoursInput && String(hoursInput.value || '').trim() === '' && hoursTyped) hoursInput.value = hoursTyped;
            if (document.activeElement !== minutesInput && String(minutesInput.value || '').trim() === '' && minutesTyped) minutesInput.value = minutesTyped;
        }, 400);
        overlay.querySelector('#zoe-self-warn-later').onclick = function() {
            laterBox.style.display = 'flex';
            try { hoursInput.focus(); hoursInput.select(); } catch(e) {}
        };
        overlay.querySelector('#zoe-self-warn-later-confirm').onclick = function() {
            clearInterval(hoursWatch);
            const h = Math.min(24, Math.max(0, parseInt(sanitizeHours() || hoursTyped || '0', 10) || 0));
            const m = Math.min(59, Math.max(0, parseInt(sanitizeMinutes() || minutesTyped || '0', 10) || 0));
            // Guarda a escolha para a próxima modal (mesma jornada ou seguinte).
            saveSelfWarnDeferPref(sport, h, m);
            let ms = (h * 60 + m) * 60000;
            // "0 horas e 0 minutos" não adia nada (o aviso reabria logo): fica
            // 1 minuto. O máximo continua a ser 24 horas.
            if (ms < 60000) ms = 60000;
            if (ms > 24 * 3600000) ms = 24 * 3600000;
            const when = new Date(Date.now() + ms);
            const totalMin = Math.round(ms / 60000);
            const hours = Math.floor(totalMin / 60);
            const minutes = totalMin % 60;
            // "Avisa-me mais tarde" não dispensa a jornada: só agenda o aviso,
            // mas o tempo escolhido fica registado no Sheets.
            postSelfWarnDecision(sport, fedName, round, 'adiar', { hours: hours, minutes: minutes, until: when.toISOString() });
            close();
            clearSelfWarnLaterTimer(guardKey);
            // Prazo guardado: sobrevive a um refresh e não depende do LD.
            saveSelfWarnLater(sport, { round: round, until: Date.now() + ms, fedName: fedName, rivalName: rivalName, opponentName: opponentName });
            window.__zoeSelfWarnLaterTimers[guardKey] = setTimeout(function() {
                delete window.__zoeSelfWarnLaterTimers[guardKey];
                // Outra aba é a activa: não apagar o adiamento nem mostrar aqui.
                // Fica guardado e a sync retoma-o quando esta aba voltar a ser
                // a activa (resumeSelfWarnLater/​syncSelfWarnAtiva_).
                if (typeof selfWarnTabIsOwner === 'function' && !selfWarnTabIsOwner()) {
                    console.log('ZOE AutoMsg: aviso vermelho reagendado — outro separador é o activo, não abre aqui (adiamento fica guardado)');
                    return;
                }
                if (selfWarnAcked(sport, round)) {
                    clearSelfWarnLater(sport);
                    console.log('ZOE AutoMsg: aviso vermelho reagendado — jornada já dispensada, não mostra');
                    return;
                }
                window.__zoeSelfWarnShownRounds[guardKey] = false;
                // Antes de voltar a mostrar: confirmar no confronto atual, como
                // o Lembrete do Desafio, se o próprio já desafiou entretanto.
                const mostrarReagendado = function() {
                    // A aba pode ter deixado de ser a dona durante a confirmação:
                    // nesse caso o adiamento fica guardado para a sync o retomar.
                    if (typeof selfWarnTabIsOwner === 'function' && !selfWarnTabIsOwner()) {
                        console.log('ZOE AutoMsg: aviso vermelho reagendado — outro separador é o activo, não abre aqui (adiamento fica guardado)');
                        return;
                    }
                    clearSelfWarnLater(sport);
                    console.log('ZOE AutoMsg: aviso vermelho reagendado — a mostrar novamente');
                    showSelfNotChallengedModal(sport, fedName, rivalName, round, opponentName);
                };
                const jaDesafiouReagendado = function() {
                    clearSelfWarnLater(sport);
                    saveSelfWarnAck(sport, round);
                    console.log('ZOE AutoMsg: aviso vermelho reagendado — o próprio já desafiou, não mostra');
                };
                const confirmarReagendado = (typeof fetchSelfChallengeDone === 'function') ? fetchSelfChallengeDone(sport, round) : null;
                if (!confirmarReagendado || typeof confirmarReagendado.then !== 'function') {
                    if (confirmarReagendado === true) jaDesafiouReagendado();
                    else mostrarReagendado();
                    return;
                }
                confirmarReagendado.then(function(done) {
                    if (done === true) { jaDesafiouReagendado(); return; }
                    mostrarReagendado();
                }).catch(function() {
                    mostrarReagendado();
                });
            }, ms);
            console.log('ZOE AutoMsg: aviso vermelho adiado ' + hours + 'h ' + minutes + 'm (volta a ' + when.toLocaleString() + ')');
        };
    }

    async function showMissingManagersList(sport) {
        const accent = getSportAccent(sport);
        const overlay = document.createElement('div');
        overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;z-index:10000003;background:rgba(0,0,0,0.5);display:flex;align-items:center;justify-content:center';
        const modal = document.createElement('div');
        modal.style.cssText = 'background:#1a1a2e;border:2px solid ' + accent + ';border-radius:10px;padding:16px 10px;font-family:Arial,sans-serif;color:#eee;font-size:13px;width:80%;max-width:340px;max-height:80vh;overflow-y:auto;box-shadow:0 4px 24px rgba(0,0,0,0.7)';
        modal.innerHTML = '<div style="display:flex;align-items:center;margin-bottom:12px;position:relative"><b style="font-size:14px;color:' + accent + ';width:100%;text-align:center">' + t('managersNotPlayed') + '</b><span id="zoe-amsg-list-x" style="cursor:pointer;font-size:16px;color:#999;position:absolute;right:0;top:0">&times;</span></div>';
        modal.innerHTML += '<div id="zoe-amsg-list-body" style="font-size:12px;color:#888">' + t('loadingList') + '</div>';
        overlay.appendChild(modal);
        document.body.appendChild(overlay);
        const close = () => overlay.remove();
        overlay.querySelector('#zoe-amsg-list-x').onclick = close;
        overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(); });
        const esc = (n) => String(n || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
        const body = modal.querySelector('#zoe-amsg-list-body');
        try {
            // verificar que a nossa federação está entre as opções do federation-select
            let ourId = extractOurFedIdFromSelectVal();
            if (!ourId) ourId = getOurFedId() || detectFedIdFromHash();
            const selValues = [];
            const selOpts = document.querySelectorAll('#federation-select option');
            for (const o of selOpts) {
                const v = (o.value || '').trim();
                if (/^\d+$/.test(v)) selValues.push(v);
            }
            if (!ourId) ourId = await fetchOurFedId();
            if (selValues.length > 0 && !selValues.includes(String(ourId))) {
                if (body) body.innerHTML = '<div style="color:#f44336">Não pertences a nenhuma das federações.</div>';
                return;
            }
            const nextRound = await fetchCurrentRoundData(sport);
            if (!nextRound) {
                if (body) body.innerHTML = '<div style="color:#f44336">Não foi possível obter os dados da jornada.</div>';
                return;
            }
            const members = await fetchClashMissingManagers(sport, nextRound);
            if (!members || !members.all || members.all.length === 0) {
                if (body) body.innerHTML = '<div style="color:#f44336">Não foi possível carregar a lista de membros do confronto.</div>';
                return;
            }
            const selfUser = (typeof detectCurrentUser === 'function' && detectCurrentUser()) || '';
            if (selfUser) {
                members.missing = members.missing.filter(m => m.name.toLowerCase() !== selfUser.toLowerCase());
            }
            if (members.missing.length === 0) {
                if (body) body.innerHTML = '<div style="color:#4caf50">Todos os managers já jogaram nesta jornada (' + members.all.length + ').</div>';
                return;
            }
            body.innerHTML = '<div style="margin-bottom:8px;color:#eee">' + t('missingToPlay') + ' <b>' + members.missing.length + '</b>' + t('missingOf') + '<b>' + members.all.length + '</b> ' + t('missingManagers') + '</div>';
            body.innerHTML += '<div style="background:#16213e;border:1px solid #ffc107;border-radius:6px;padding:8px 10px;max-height:220px;overflow-y:auto">' + members.missing.map(m => '<div style="padding:2px 0"><label style="display:flex;align-items:center;gap:6px;cursor:pointer"><input type="checkbox" class="zoe-amsg-list-cb" value="' + m.uid + '" checked> ' + esc(m.name) + (m.team ? ' (' + esc(m.team) + ')' : '') + (m.isMain ? ' <span style="color:#ffc107">' + t('mainMember') + '</span>' : '') + '</label></div>').join('') + '</div>';
            body.innerHTML += '<div style="margin-top:6px;color:#888;font-size:11px">' + t('deselectManagers') + '</div>';
            const listRef = await resolveAutoMsgReference(sport, nextRound);
            const sent = getAutoMsgSentState(sport, {
                round: nextRound.round,
                season: nextRound.season || '',
                division: nextRound.division || '',
                ts: listRef.refTs || nextRound.ts || 0
            });
            const bulkSent = !!(sent && sent.round === nextRound.round);
            const sendBtnColor = sport === 'hockey' ? '#1565c0' : '#2e7d32';
            const sendBtnStyle = bulkSent
                ? 'background:#555;color:#999;border:none;padding:6px 16px;border-radius:4px;font-size:12px;cursor:not-allowed'
                : 'background:' + sendBtnColor + ';color:#fff;border:none;padding:6px 16px;border-radius:4px;cursor:pointer;font-size:12px';
            body.innerHTML += '<div style="display:flex;justify-content:center;align-items:center;gap:12px;margin-top:12px"><button id="zoe-amsg-list-send" style="' + sendBtnStyle + '">' + t('sendMessageBtn') + '</button></div>';
            const sendBtn = modal.querySelector('#zoe-amsg-list-send');
            if (sendBtn && !bulkSent) {
                sendBtn.onclick = () => {
                    const checked = Array.prototype.filter.call(modal.querySelectorAll('.zoe-amsg-list-cb'), cb => cb.checked).map(cb => cb.value);
                    if (checked.length === 0) {
                        alert(t('chatSelectManager'));
                        return;
                    }
                    close();
                    executeAutoMessage(sport, false, checked).catch(function(e) { console.log('ZOE AutoMsg: erro ao enviar via lista:', e); });
                };
            }
        } catch(e) {
            console.warn('ZOE AutoMsg: erro ao mostrar lista:', e.message);
            const body = modal.querySelector('#zoe-amsg-list-body');
            if (body) body.innerHTML = '<div style="color:#f44336">Erro ao carregar a lista: ' + esc(String(e.message || e)) + '</div>';
        }
    }

    function ensureAutoMsgStatusEl(sport) {
        if (window._zoeAutoMsgStatusEl && window._zoeAutoMsgStatusEl.parentNode) {
            if (!window._zoeAutoMsgStatusEl.onclick) window._zoeAutoMsgStatusEl.onclick = () => showMissingManagersList(sport);
            return window._zoeAutoMsgStatusEl;
        }
        const el = document.createElement('div');
        el.id = 'zoe-automsg-status';
        el.style.cssText = 'padding:6px 12px;background:#1a1a2e;color:#ffc107;border:1px solid #ffc107;border-radius:6px;cursor:pointer;white-space:nowrap';
        el.title = 'Clicar para ver os managers em falta';
        el.onclick = () => showMissingManagersList(sport);
        ensureStatusCorner().appendChild(el);
        window._zoeAutoMsgStatusEl = el;
        return el;
    }

    // Estado do Lembrete do Desafio no canto inferior direito, igual ao do
    // AutoRun. Antes o indicador só era escrito em dois caminhos (agendado e
    // desativado), por isso quando o lembrete parava numa espera ou num
    // adiamento não aparecia NADA no canto e não havia forma de saber se o
    // lembrete estava vivo. Todos os caminhos escrevem aqui.
    function setAutoMsgStatusText(sport, txt) {
        try {
            if (!window.location.search.includes('p=federations')) return;
            ensureAutoMsgStatusEl(sport).textContent = txt;
        } catch(e) {}
    }

    async function scheduleAutoMessage(sport, skipRound) {
        const settings = getClashSettings(sport);
        if (!settings.autoMessage || !(settings.autoMessageTemplate && settings.autoMessageTemplate.trim())) {
            console.log('ZOE AutoMsg: desativado');
            if (window._zoeAutoMsgTimer) { clearTimeout(window._zoeAutoMsgTimer); window._zoeAutoMsgTimer = null; }
            setAutoMsgStatusText(sport, t('automessageInactive'));
            return;
        }
        // O Lembrete do Desafio é independente da Publicação no Painel e da Mensagem Privada.
        // Se o fluxo do Clash estiver a correr (auto ou manual), espera que termine: assim não
        // lhe soma o pedido do deadline ao MZ nem compete com os pedidos do fluxo. A lógica do
        // lembrete (janelas, destinatários, cancelamento) não muda — só o momento em que corre.
        if (startClashScreenshotFlow._running) {
            // Loga uma vez por fluxo, para não encher a consola enquanto o fluxo demora.
            if (!window._zoeAutoMsgDeferred) {
                window._zoeAutoMsgDeferred = true;
                console.log('ZOE AutoMsg: fluxo do Clash em curso — reagendar para depois de terminar');
            }
            setAutoMsgStatusText(sport, t('automessageWaitingFlow'));
            if (window._zoeAutoMsgDeferTimer) clearTimeout(window._zoeAutoMsgDeferTimer);
            window._zoeAutoMsgDeferTimer = setTimeout(() => {
                window._zoeAutoMsgDeferTimer = null;
                scheduleAutoMessage(sport, skipRound).catch(function(e) { console.log('ZOE AutoMsg: erro ao reagendar:', e); });
            }, 5000);
            return;
        }
        window._zoeAutoMsgDeferred = false;
        const offsetHours = settings.autoMessageBefore || 24;
        const offsetMs = offsetHours * 3600000;
        // a data de referência da automensagem passa a ser o FIM da jornada atual,
        // detetado no topo da página do Clash (?p=federations&sub=clash)
        const clashDeadline = await fetchClashDeadlineEnd(sport);
        let nextRound = await fetchCurrentRoundData(sport);
        if (!nextRound) {
            console.log('ZOE AutoMsg: não foi possível obter os dados do calendário');
            if (!clashDeadline) {
                console.log('ZOE AutoMsg: também sem deadline do Clash, desativar');
                setAutoMsgStatusText(sport, t('automessageNoRound'));
                return;
            }
            // fallback: apenas com o deadline do Clash conseguimos agendar
            nextRound = { round: 0, ts: clashDeadline, season: '', division: '', rivalId: null, cid: null, rivalName: '', allRounds: [] };
        }
        const calRoundTs = nextRound.ts;
        const refInfo = await resolveAutoMsgReference(sport, nextRound, clashDeadline);
        if (refInfo.usedDeadline) {
            console.log('ZOE AutoMsg: a usar deadline do fim da jornada como referência:', new Date(refInfo.deadline).toLocaleString());
            nextRound = Object.assign({}, nextRound, { ts: refInfo.deadline });
        }
        if (skipRound && nextRound.round === skipRound) {
            console.log('ZOE AutoMsg: jornada #' + nextRound.round + ' ja tem mensagem, a aguardar próxima...');
            const skipPlan = computeAutoMsgNextCheckAfterSkip_(nextRound, skipRound, offsetMs, Date.now());
            const nextMs = skipPlan.nextMs;
            if (skipPlan.reason === 'next-round') {
                console.log('ZOE AutoMsg: próxima jornada real: #' + skipPlan.nextRound.round + ' ' + new Date(skipPlan.nextRound.ts).toLocaleString());
            } else if (skipPlan.reason === 'last-round-after-deadline') {
                console.log('ZOE AutoMsg: última jornada da época (#' + skipRound + '); a reavaliar após o deadline ' + new Date(nextMs).toLocaleString());
            } else {
                console.log('ZOE AutoMsg: última jornada da época (#' + skipRound + ') já terminou; a reavaliar daqui a 6h');
            }
            const delay2 = nextMs - Date.now();
            if (delay2 > 60000) {
                const fmt2 = formatHorasAte;
                console.log('ZOE AutoMsg: reagendado para daqui ' + fmt2(delay2));
                if (window._zoeAutoMsgTimer) clearTimeout(window._zoeAutoMsgTimer);
                window._zoeAutoMsgTimer = setTimeout(() => { executeAutoMessage(sport, true); }, delay2);
                if (window.location.search.includes('p=federations')) {
                    ensureAutoMsgStatusEl(sport).textContent = t('automessagePrefix') + fmt2(delay2) + t('automessageUntil');
                }
            }
            return;
        }
        const sentSt0 = getAutoMsgSentState(sport, nextRound);
        if (!skipRound && !(sentSt0 && sentSt0.round === nextRound.round)) {
            const skipInfo = getAutoMsgSkipRound(sport);
            if (skipInfo && skipInfo.round === nextRound.round) {
                const skipDate = skipInfo.roundTs;
                const curDate = calRoundTs;
                if (skipDate && curDate && Math.abs(skipDate - curDate) > 3600000) {
                    console.log('ZOE AutoMsg: skip da jornada #' + nextRound.round + ' pertence a outra época (datas diferentes), a limpar...');
                    GM_setValue('zoe_automessage_skip_' + sport, 'null');
                } else {
                    console.log('ZOE AutoMsg: jornada #' + nextRound.round + ' cancelada pelo utilizador, a aguardar próxima...');
                    await scheduleAutoMessage(sport, nextRound.round);
                    return;
                }
            }
        }
        const nextRoundMs = nextRound.ts;
        const nowMs = Date.now();
        let triggerMs = nextRoundMs - offsetMs;
        let forceSend = false;
        let isDefer = false;
        if (triggerMs <= nowMs) {
            if (nextRoundMs > nowMs || (nowMs - nextRoundMs) < 86400000) {
                console.log('ZOE AutoMsg: janela passou mas jornada ainda relevante, a verificar...');
                const sentState = getAutoMsgSentState(sport, nextRound);
                if (sentState && sentState.round === nextRound.round) {
                    console.log('ZOE AutoMsg: já enviada, reagendar...');
                    await scheduleAutoMessage(sport, sentState.round);
                    return;
                }
                const deferUntil = getAutoMsgDeferUntil(sport, nextRound.round);
                if (deferUntil > nowMs) {
                    console.log('ZOE AutoMsg: adiado até', new Date(deferUntil).toLocaleTimeString());
                    triggerMs = deferUntil;
                    forceSend = false;
                    isDefer = true;
                } else {
                    triggerMs = nowMs;
                    forceSend = true;
                }
            } else {
                console.log('ZOE AutoMsg: fora da janela, a aguardar próxima...');
                const nextAfter = getNextRoundFromList(nextRound.allRounds, nextRound.round);
                if (nextAfter) {
                    triggerMs = nextAfter.ts - offsetMs;
                } else {
                    // Última jornada da época e já fora da janela: reavaliar
                    // periodicamente em vez de ficar sem timer nenhum.
                    const weekFallback = nextRoundMs + (7 * 86400000) - offsetMs;
                    triggerMs = weekFallback > nowMs ? weekFallback : nowMs + (6 * 3600000);
                    console.log('ZOE AutoMsg: última jornada da época e já fora da janela; próxima verificação ' + new Date(triggerMs).toLocaleString());
                }
            }
        }
        // Um "adiar 10 minutos" é uma ordem do utilizador e tem de valer em
        // TODOS os reagendamentos: o timer de 10 min vivia só na página e
        // morria em cada navegação do MZ, e este agendamento só consultava o
        // adiamento quando a janela já tinha passado. Era por isso que a modal
        // não voltava 10 minutos depois (log 00:06:30 → nada às 00:16:30).
        const adiamentoGuardado = getAutoMsgDeferUntilAnyRound(sport);
        if (adiamentoGuardado > nowMs + 5000) {
            if (forceSend || adiamentoGuardado < triggerMs) {
                triggerMs = adiamentoGuardado;
                forceSend = false;
                isDefer = true;
                console.log('ZOE AutoMsg: adiamento manual respeitado — próxima tentativa ' + new Date(triggerMs).toLocaleString());
            }
        } else {
            // Adiamento que acabou de expirar (até 2 min): o lembrete volta já.
            // Sem isto, uma página carregada nos segundos finais do prazo (a
            // guarda acima só aceitava prazos a mais de 5 s) deitava fora o
            // adiamento e só voltava no horário normal da jornada.
            const recDef = getAutoMsgDeferRecord(sport);
            const untilDef = recDef ? Number(recDef.until || 0) : 0;
            if (untilDef && nowMs >= untilDef && (nowMs - untilDef) <= 120000) {
                triggerMs = nowMs;
                forceSend = true;
                isDefer = true;
                console.log('ZOE AutoMsg: adiamento manual expirou há pouco — lembrete já');
            }
        }
        const delay = triggerMs - nowMs;
        if (delay < 60000 && !forceSend && !isDefer) {
            console.log('ZOE AutoMsg: menos de 1 minuto, ignorar');
            setAutoMsgStatusText(sport, t('automessagePrefix') + formatHorasAte(delay) + t('automessageUntil'));
            return;
        }
        const fmt = formatHorasAte;
        if (!forceSend) console.log('ZOE AutoMsg: agendado para', new Date(triggerMs).toLocaleString(), '(daqui ' + fmt(delay) + ')');
        if (window._zoeAutoMsgTimer) clearTimeout(window._zoeAutoMsgTimer);
        if (forceSend) {
            console.log('ZOE AutoMsg: a enviar agora...');
            await executeAutoMessage(sport, true);
            return;
        }
        // Reagendar anula qualquer acordar por foco pendente (não deve disparar
        // antes do horário agora calculado).
        clearAutoMsgWake();
        window._zoeAutoMsgTimer = setTimeout(() => { executeAutoMessage(sport, true); }, delay);
        if (window.location.search.includes('p=federations')) {
            ensureAutoMsgStatusEl(sport).textContent = t('automessagePrefix') + fmt(delay) + t('automessageUntil');
        }
    }

    async function executeAutoMessage(sport, fromAuto, selectedUids) {
        if (window.__zoeAutoMsgSendInFlight) {
            console.log('ZOE AutoMsg: envio já em curso noutro processo, a ignorar para evitar duplicados/ordem trocada');
            return;
        }
        window.__zoeAutoMsgSendInFlight = true;
        // Um adiamento manual é uma ordem do utilizador: qualquer disparo antes
        // do prazo (foco da janela, listener antigo, painel reaberto) volta a
        // agendar em vez de abrir a modal outra vez.
        if (fromAuto) {
            const adiadoAte = getAutoMsgDeferUntilAnyRound(sport);
            if (adiadoAte > Date.now() + 5000) {
                console.log('ZOE AutoMsg: adiado até ' + new Date(adiadoAte).toLocaleString() + ' — este disparo é ignorado');
                window.__zoeAutoMsgSendInFlight = false;
                if (window._zoeAutoMsgTimer) clearTimeout(window._zoeAutoMsgTimer);
                window._zoeAutoMsgTimer = setTimeout(() => { executeAutoMessage(sport, true); }, adiadoAte - Date.now());
                return;
            }
        }
        // O prazo do adiamento manual já passou: fica cumprido. Sem isto, o vigia
        // e os reagendamentos voltavam a ver o prazo antigo e reabriam a modal.
        try {
            const recDef = getAutoMsgDeferRecord(sport);
            if (recDef && Number(recDef.until || 0) <= Date.now()) clearAutoMsgDefer(sport);
        } catch(e) {}
        const autoMsgLogStartSeq = zoeLogSeq;
        const autoMsgStartedAt = Date.now();
        const autoMsgTiming = {};
        let autoMsgAttempted = false;
        let autoMsgError = null;
        let autoMsgRound = null;
        let autoMsgPageInfo = null;
        let autoMsgRivalId = null;
        // Nome da federação adversária desta jornada (coluna "Federação Rival"
        // da aba Sync). Sai da página do Clash, como no aviso do próprio.
        let autoMsgRivalFedName = '';
        // Linha da aba Sync da nossa federação lida nesta passagem (usada
        // quando a imagem não foi gerada nesta jornada: a linha tem sempre o
        // nome da federação rival em I e o adversário em K).
        let autoMsgSyncRow = null;
        let autoMsgTotal = 0;
        let autoMsgSentOk = 0;
        // Janela real de envio do lembrete: instante em que começou a 1.ª
        // mensagem e instante em que a última ficou confirmada. É isto (e só
        // isto) que a coluna L (Duração) mostra.
        let autoMsgFirstSentAt = 0;
        let autoMsgLastSentAt = 0;
        let autoMsgFailed = 0;
        let autoMsgSuccessNames = [];
        let autoMsgFailNames = [];
        let autoMsgPartial = false;
        let autoMsgFailures = [];
        let autoMsgModalAppeared = false;
        let autoMsgDecision = null;
        let autoMsgEarlyError = false;
        let autoMsgCurrentManager = null;
        let autoMsgLastMsg = '';
        const addAutoMsgFailure = (stage, reason, member, trace) => {
            const item = { stage: stage, reason: String(reason || 'Falha desconhecida') };
            if (member) { item.name = member.name; item.uid = member.uid; }
            if (trace) item.trace = trace;
            autoMsgFailures.push(item);
            return item;
        };
        const settings = getClashSettings(sport);
        if (!settings.autoMessage || !(settings.autoMessageTemplate && settings.autoMessageTemplate.trim())) {
            console.log('ZOE AutoMsg: desativado');
            window.__zoeAutoMsgSendInFlight = false;
            setAutoMsgStatusText(sport, t('automessageInactive'));
            return;
        }
        // Adiar o envio e voltar a tentar. Só a aba escondida deve adiar: o
        // lembrete precisa que a página esteja à vista para a modal ser vista e
        // confirmada. Estar "sem foco" com a aba visível (consola de devtools
        // aberta, barra de endereços, outra janela por cima) não impede nada —
        // era isso que deixava o lembrete preso em "sem foco" para sempre.
        // statusTxt: texto do indicador do canto. O chamador que sabe o motivo
        // concreto passa-o aqui — senão o genérico "a aguardar" tapava o motivo
        // real (ex.: "à espera do Clash da jornada").
        const autoMsgDefer = (retryMs, reason, statusTxt) => {
            const attempt = (window.__zoeAutoMsgRetries = (window.__zoeAutoMsgRetries || 0) + 1);
            let vis = '?', foc = '?';
            try { vis = String(document.visibilityState); foc = String(document.hasFocus()); } catch(e) {}
            console.log('ZOE AutoMsg: ' + reason + ' (visibilidade=' + vis + ', foco=' + foc + ', tentativa ' + attempt + '), a reenviar em ' + Math.round(retryMs / 1000) + 's');
            setAutoMsgStatusText(sport, statusTxt || t('automessageWaiting'));
            window.__zoeAutoMsgSendInFlight = false;
            if (window._zoeAutoMsgTimer) clearTimeout(window._zoeAutoMsgTimer);
            window._zoeAutoMsgTimer = setTimeout(() => { executeAutoMessage(sport, true); }, retryMs);
            // Voltar a tentar logo que a aba fique visível, em vez de esperar o timer.
            clearAutoMsgWake();
            window.__zoeAutoMsgWake = () => {
                try { if (document.visibilityState === 'hidden') return; } catch(e) {}
                // Dispara uma só vez: era por ficar instalado para sempre que
                // qualquer clique na página relançava o lembrete, mesmo depois
                // de o utilizador o ter adiado à mão.
                clearAutoMsgWake();
                const adiadoAte = getAutoMsgDeferUntilAnyRound(sport);
                if (adiadoAte > Date.now()) {
                    console.log('ZOE AutoMsg: adiamento manual em curso, foco ignorado (volta a ' + new Date(adiadoAte).toLocaleTimeString() + ')');
                    if (window._zoeAutoMsgTimer) clearTimeout(window._zoeAutoMsgTimer);
                    window._zoeAutoMsgTimer = setTimeout(() => { executeAutoMessage(sport, true); }, adiadoAte - Date.now());
                    return;
                }
                if (window._zoeAutoMsgTimer) clearTimeout(window._zoeAutoMsgTimer);
                window._zoeAutoMsgTimer = setTimeout(() => { executeAutoMessage(sport, true); }, 2000);
            };
            try { window.addEventListener('focus', window.__zoeAutoMsgWake); } catch(e) {}
            try { document.addEventListener('visibilitychange', window.__zoeAutoMsgWake); } catch(e) {}
        };
        const autoMsgTabHidden = () => {
            try { return document.visibilityState === 'hidden'; } catch(e) { return false; }
        };
        // Num separador em segundo plano não vale a pena segurar o lock.
        if (fromAuto && autoMsgTabHidden()) {
            autoMsgDefer(60000 + Math.floor(Math.random() * 15000), 'separador em segundo plano');
            return;
        }
        if (fromAuto) {
            if (!acquireAutoMsgLock(sport)) {
                // Enquanto o lock for de outro separador, verificar com frequência:
                // assim que ele expirar ou for dado como morto (130 s sem
                // heartbeat) este separador pega no lembrete em segundos, em vez
                // de esperar mais um minuto inteiro de cada vez.
                autoMsgDefer(10000, 'outro separador está a enviar o lembrete');
                return;
            }
            startAutoMsgLockHeartbeat();
        }
        // Chegou a vez deste separador: as tentativas anteriores deixam de contar.
        window.__zoeAutoMsgRetries = 0;
        try {
            const nextRound = await fetchCurrentRoundData(sport);
            if (!nextRound) {
                console.log('ZOE AutoMsg: sem dados, abortar envio');
                autoMsgEarlyError = true;
                addAutoMsgFailure('fetch-round', 'Não foi possível obter os dados da jornada');
                return;
            }
            autoMsgRound = nextRound.round;
            autoMsgRivalId = nextRound.rivalId || null;
            // Sem adversário no calendário: usar o que outro dispositivo gravou
            // na aba Sync para esta jornada.
            if (!nextRound.rivalName) {
                const syncRival = await getSyncRivalForRound(sport, nextRound.round);
                if (syncRival) {
                    nextRound.rivalName = syncRival;
                    // Marca de onde veio: o nome da aba Sync é o adversário
                    // (manager/equipa), NÃO é uma federação — não pode ir para o
                    // campo "Federação Adversária" da modal.
                    nextRound.rivalFromSync = true;
                    console.log('ZOE AutoMsg: adversário recuperado da aba Sync =', syncRival);
                }
            }
            // Guardar já a jornada/época: se ocorrer um erro antes da modal
            // (ou antes de chegar à construção mais abaixo), o log mantém a época.
            autoMsgPageInfo = {
                round: String(nextRound.round),
                season: nextRound.season || '',
                division: nextRound.division || '',
                rival: nextRound.rivalName || ''
            };
            // Rival do nosso manager nesta jornada segundo a aba Sync (coluna J)
            // guardado já aqui: fica para o resto da jornada mesmo que a página do
            // Clash ainda mostre o confronto anterior (no telemóvel mostrava).
            try {
                const syncRow = await fetchSyncState(sport);
                if (syncRow) {
                    autoMsgSyncRow = syncRow;
                    if (String(syncRow.round || '').trim() === String(nextRound.round).trim() &&
                        (syncRow.rivalE || syncRow.rivalU || syncRow.rivalFed)) {
                        saveRoundRival(sport, nextRound.round, nextRound.season, syncRow.rivalU, syncRow.rivalE, syncRow.rivalFed);
                    }
                }
            } catch(e) {}
            const refInfo = await resolveAutoMsgReference(sport, nextRound);
            const roundInfo = {
                round: nextRound.round,
                season: nextRound.season || '',
                division: nextRound.division || '',
                ts: refInfo.refTs || nextRound.ts || 0
            };
            if (refInfo.usedDeadline) {
                console.log('ZOE AutoMsg: envio usa o deadline do fim da jornada como referência:', new Date(refInfo.deadline).toLocaleString());
            }
            // Trava do prazo: o Lembrete do Desafio só pode aparecer a partir de
            // (offset) horas ANTES da referência do fim da jornada. Um disparo
            // vindo de um temporizador criado com a referência antiga (o INÍCIO
            // da jornada no calendário) abria a modal poucas horas depois de a
            // jornada começar, quando ainda faltavam dias para o prazo (log1 de
            // 05/12 00:57: jornada #7 começou a 04/12 00:00 e a modal abriu
            // logo, embora o deadline só seja a 08/12 14:00 — 2d 14h depois).
            // Agora, se ainda não chegou a hora, volta a agendar em vez de abrir.
            if (fromAuto) {
                const offsetHoursGate = getClashSettings(sport).autoMessageBefore || 24;
                const refGate = Number(refInfo.refTs || 0);
                const earliestGate = refGate - offsetHoursGate * 3600000;
                const nowGate = Date.now();
                if (refGate && nowGate < earliestGate - 5 * 60000) {
                    console.log('ZOE AutoMsg: ainda faltam ' + formatHorasAte(earliestGate - nowGate) +
                        ' para o lembrete (referência ' + new Date(refGate).toLocaleString() +
                        ') — a reagendar em vez de abrir a modal');
                    releaseAutoMsgLock();
                    window.__zoeAutoMsgSendInFlight = false;
                    await scheduleAutoMessage(sport).catch(function(err) { console.log('ZOE AutoMsg: erro ao reagendar:', err); });
                    return;
                }
            }
            const sent = getAutoMsgSentState(sport, roundInfo);
            if (sent && sent.round === nextRound.round) {
                console.log('ZOE AutoMsg: jornada #' + nextRound.round + ' já enviada, a reagendar...');
                await scheduleAutoMessage(sport, nextRound.round);
                return;
            }
            const fetchFailure = {};
            const members = await fetchClashMissingManagers(sport, nextRound, fetchFailure);
            if (!members) {
                console.log('ZOE AutoMsg: lista de membros indisponível, a tentar mais tarde');
                autoMsgEarlyError = true;
                addAutoMsgFailure(fetchFailure.stage || 'members', fetchFailure.reason || 'Lista de membros indisponível');
                await scheduleAutoMessage(sport).catch(function(err) { console.log('ZOE AutoMsg: erro ao reagendar:', err); });
                return;
            }
            // A página do Clash pode ainda ser a da jornada anterior (o
            // confronto novo só abre perto do início). Isto NÃO bloqueia as
            // modais: o lembrete e o aviso do próprio aparecem na mesma (como na
            // versão funcional), porque são independentes entre si e o envio só
            // acontece depois de o utilizador confirmar. O que fica protegido é
            // só o NOME: adversário e federação rival nunca vêm da página
            // quando ela é de outra jornada (foi assim que apareceu o
            // 大汉•天柱下… da jornada 4 como adversário da 5). Fica registado na
            // consola/JSON de diagnóstico (1×/30 min por jornada) e não entra na
            // folha.
            if (members.clashPageRivalId && nextRound.rivalId && String(members.clashPageRivalId) !== String(nextRound.rivalId)) {
                const mismatchMsg = 'o calendário diz rival ' + nextRound.rivalId +
                    ' e a página do Clash mostra ' + members.clashPageRivalId + ' (manda a página)';
                if (shouldLogRoundWait(sport, nextRound.round, nextRound.season)) {
                    console.log('ZOE AutoMsg: ' + mismatchMsg + ' - a continuar (só o nome do adversário fica protegido)', JSON.stringify({
                        action: 'roundWait',
                        sport: sport,
                        round: String(nextRound.round),
                        season: String(nextRound.season || ''),
                        clashPageRivalId: String(members.clashPageRivalId || ''),
                        expectedRivalId: String(members.expectedRivalId || ''),
                        reason: 'round-mismatch',
                        blocking: false
                    }));
                } else {
                    console.log('ZOE AutoMsg: ' + mismatchMsg + ' - diagnóstico desta jornada já registado há pouco (novo só daqui a 30 min)');
                }
            }
            const round = nextRound.round;
            // Aviso vermelho do próprio utilizador: ele é excluído da mensagem
            // (o lembrete é para os outros), por isso é aqui que fica a saber que
            // ainda não desafiou o adversário da federação.
            const selfChallenge = getSelfChallengeStatus_(members);
            const selfWarnFedName = extractOurFedName((getFedIdStorage()[sport] || getOurFedId() || null), sport) || '';
            // Federação adversária: o nome sai da própria página do Clash (a
            // federação que não é a nossa na tabela .clash-standings) — é a que
            // está à vista em ?p=federations&sub=clash, como o utilizador
            // confirmou. O nome do calendário fica só como último recurso (já
            // veio trocado em relação à página).
            let selfWarnRivalName = '';
            try {
                const ourFedIdForName = getFedIdStorage()[sport] || getOurFedId() || '';
                selfWarnRivalName = extractRivalFedNameFromClashHtml(members.clashHtml || '', ourFedIdForName);
            } catch(e) { selfWarnRivalName = ''; }
            // De onde veio cada campo (vai para o log: um "—" ou um nome
            // trocado na modal não se consegue diagnosticar sem isto).
            let selfWarnRivalSrc = selfWarnRivalName ? 'pagina do Clash' : '';
            // Sem página (o caso de a imagem não ter sido gerada nesta jornada):
            // a federação adversária vem da aba Sync, coluna I, onde já ficou
            // gravada para esta jornada.
            if (!selfWarnRivalName) {
                const syncStoredFed = getRoundRival(sport, round, nextRound.season || '');
                const fedDaJornada = syncStoredFed ? String(syncStoredFed.rivalFed || '').trim() : '';
                if (fedDaJornada) {
                    selfWarnRivalName = fedDaJornada;
                    selfWarnRivalSrc = 'aba Sync (I) guardada (jornada ' + round + ')';
                }
            }
            if (!selfWarnRivalName && autoMsgSyncRow) {
                const fedDaLinha = String(autoMsgSyncRow.rivalFed || '').trim();
                if (fedDaLinha) {
                    selfWarnRivalName = fedDaLinha;
                    const mesmaJornadaLinha = String(autoMsgSyncRow.round || '').trim() === String(round).trim();
                    selfWarnRivalSrc = 'aba Sync (I)' + (mesmaJornadaLinha ? ' (jornada ' + round + ')' : ' (linha da jornada ' + (autoMsgSyncRow.round || '?') + ')');
                }
            }
            // O nome do calendário só entra se não houver rival na página nem na
            // aba Sync, ou se ambos concordarem: com a página a mostrar outro
            // rival, esse nome é da jornada seguinte (era o ManagerZone
            // Indonesia Community).
            const calendarioConfiavel = !members.clashPageRivalId || !nextRound.rivalId ||
                String(members.clashPageRivalId) === String(nextRound.rivalId);
            if (!selfWarnRivalName && !nextRound.rivalFromSync && calendarioConfiavel) {
                selfWarnRivalName = String(nextRound.rivalName || '').trim();
                if (selfWarnRivalName) selfWarnRivalSrc = 'calendario (fid ' + String(nextRound.rivalId || '?') + ')';
            }
            // O mesmo nome vai para a aba Sync (coluna "Federação Rival") quando
            // o Lembrete do Desafio é registado.
            autoMsgRivalFedName = selfWarnRivalName || '';
            // Adversário do próprio nesta jornada (a equipa que ele tem de
            // desafiar), por ordem de fiabilidade:
            //   0) Sync coluna J guardada para esta jornada;
            //   1) coluna J da aba Sync (cache local) e 2) a mesma no servidor;
            //   3) a linha da tabela do Clash onde a nossa equipa aparece;
            //   4) o par que o matcher nos atribuiu.
            let selfWarnOpponentName = '';
            // Só vale a pena procurar quando o aviso vai mesmo aparecer; o log
            // abaixo diz, fonte a fonte, o que falhou (sem isto, um "—" na
            // modal não se consegue diagnosticar à distância).
            if (!selfChallenge || !selfChallenge.played) {
                const oppDebug = [];
                let oppSrc = '';
                // Declarado fora do try: o diagnóstico abaixo (depois do catch)
                // também o usa — dentro do try dava "pageMatchesRound is not
                // defined" e a excepção matava o lembrete ("Upload falhou").
                let pageMatchesRound = false;
                try {
                    const selfNameKey = selfChallenge ? normalizeManagerName_(selfChallenge.name) : '';
                    const selfMember = selfNameKey ? members.all.find(m => normalizeManagerName_(m.name) === selfNameKey) : null;
                    let selfTeam = (selfMember && selfMember.team) || '';
                    if (!selfTeam) {
                        // A lista de membros da federação traz o nome do manager mas
                        // não a equipa; sem a equipa a tabela do Clash não consegue
                        // reconhecer a nossa linha. O matcher guarda o par
                        // (utilizador ↔ equipa), de onde ela vem.
                        try {
                            const meKey = clashNormName((typeof detectCurrentUser === 'function' ? detectCurrentUser() : '') || '');
                            const pares = getClashPairings(sport);
                            const meu = (pares && meKey) ? (pares.pairs || []).find(p => clashNormName(p.user) === meKey) : null;
                            if (meu && meu.team) selfTeam = String(meu.team);
                        } catch(e) {}
                    }
                    // O rival do calendário manda: só entram fontes que possam
                    // provar que são desta jornada. A página genérica do Clash e
                    // os pares sem jornada eram a origem do adversário errado.
                    // A página ?p=federations&sub=clash (pedida sem cid) mostra o
                    // confronto a decorrer, por isso o rival dela manda sobre o
                    // do calendário (que pode já estar na jornada seguinte).
                    const expectedRivalId = members.clashPageRivalId
                        ? String(members.clashPageRivalId)
                        : (members.expectedRivalId ? String(members.expectedRivalId) : '');
                    // Basta a página trazer um rival legível: é a jornada actual.
                    pageMatchesRound = !!members.clashPageRivalId;
                    // 0) Aba Sync, coluna J (equipa do rival do nosso manager): é a
                    //    fonte confirmada pelo utilizador e vale até ao fim da
                    //    jornada. Não depende de a página do Clash já mostrar o
                    //    confronto novo — no telemóvel ainda mostrava o anterior
                    //    (大汉部落) e daí saía o adversário errado.
                    const syncStored = getRoundRival(sport, round, nextRound.season || '');
                    if (syncStored) {
                        selfWarnOpponentName = String(syncStored.rivalE || syncStored.rivalU || '').trim();
                        if (selfWarnOpponentName) oppSrc = 'sync J guardada (jornada ' + round + ')';
                        oppDebug.push('sync J (guardado)=' + (selfWarnOpponentName || '—'));
                    }
                    // 1) Aba Sync (coluna J) guardada no browser. Só vale a linha
                    //    DESTA jornada: o J de uma linha da jornada anterior é o
                    //    adversário do confronto antigo e era isso que fazia
                    //    voltar o 大汉•天柱下… (log 00:18:35, página sem rival).
                    if (!selfWarnOpponentName) {
                        const cachedPair = getCachedSyncRival(sport, round, null, nextRound.season || '');
                        const parDaJornada = !!cachedPair &&
                            String(cachedPair.round || '').trim() === String(round).trim();
                        if (parDaJornada) {
                            selfWarnOpponentName = String(cachedPair.rivalE || cachedPair.rivalU || '').trim();
                            if (selfWarnOpponentName) oppSrc = 'sync local (jornada ' + cachedPair.round + ')';
                        }
                        oppDebug.push('sync local=' + (selfWarnOpponentName || '—') +
                            (cachedPair && cachedPair.round ? ' (jornada ' + cachedPair.round + ')' : (cachedPair ? ' (sem jornada)' : '')) +
                            (parDaJornada || !cachedPair ? '' : ' — ignorada: de outra jornada'));
                    }
                    // 2) A mesma linha da Sync no servidor: cobre a tabela gerada
                    //    noutro dispositivo ou a cache local já limpa. Também só
                    //    serve a linha desta jornada.
                    if (!selfWarnOpponentName) {
                        const st = await fetchSyncState(sport);
                        if (st) {
                            const mesmaJornada = String(st.round || '').trim() === String(round).trim();
                            if (mesmaJornada) {
                                selfWarnOpponentName = String(st.rivalE || st.rivalU || '').trim();
                                if (selfWarnOpponentName) oppSrc = 'sync servidor (jornada ' + st.round + ')';
                            }
                            oppDebug.push('sync servidor=' + (selfWarnOpponentName || '—') + ' (jornada ' + (st.round || '?') + ')' +
                                (mesmaJornada ? '' : ' — ignorada: de outra jornada'));
                        } else {
                            oppDebug.push('sync servidor=sem linha');
                        }
                    }
                    // 3) Linha da tabela do Clash onde a nossa equipa aparece (só
                    //    quando a página é comprovadamente a desta jornada).
                    if (!selfWarnOpponentName && pageMatchesRound) {
                        selfWarnOpponentName = extractClashOpponentTeam(members.clashHtml || '', selfTeam);
                        if (selfWarnOpponentName) oppSrc = 'tabela do Clash';
                        oppDebug.push('tabela=' + (selfWarnOpponentName || '—'));
                    } else if (!selfWarnOpponentName) {
                        oppDebug.push('tabela=ignorada (página de outra jornada)');
                    }
                    // 4) Par do matcher (guardado até ao fim da jornada). Procura
                    // pelo username e, se a coluna do utilizador não bater (a
                    // tabela às vezes traz a equipa na 1.ª coluna), pela equipa.
                    // Pares sem jornada (obtidos ao abrir a página) só valem
                    // quando o rival guardado é o desta jornada.
                    if (!selfWarnOpponentName) {
                        const data = getClashPairings(sport);
                        if (!data) {
                            oppDebug.push('pares=nenhum guardado');
                        } else {
                            const r = (data.round === null || data.round === undefined) ? '' : String(data.round).trim();
                            const roundOk = !r || r === String(round).trim();
                            const dataRival = data.rivalId ? String(data.rivalId) : '';
                            const rivalOk = !expectedRivalId || !dataRival || dataRival === expectedRivalId;
                            // Sem jornada guardada, o par só prova que é desta
                            // jornada se o rival guardado for o do calendário.
                            // Sem rival no calendário não há prova: fica "—".
                            const provisionalOk = !!r || (!!expectedRivalId && dataRival === expectedRivalId);
                            const pairOk = roundOk && rivalOk && provisionalOk;
                            const me = clashNormName((typeof detectCurrentUser === 'function' ? detectCurrentUser() : '') || '');
                            let pair = null;
                            if (pairOk) {
                                if (me) pair = data.pairs.find(p => clashNormName(p.user) === me) || null;
                                if (!pair && selfTeam) pair = data.pairs.find(p => clashNormName(p.team) === clashNormName(selfTeam)) || null;
                            }
                            oppDebug.push('pares=' + (pair ? (pair.rival || pair.rivalUser || 'par sem rival') : 'sem par') +
                                ' (jornada ' + (r || '?') + ', rival=' + (dataRival || '?') + ', ' + data.pairs.length + ' pares' +
                                (roundOk ? '' : ', de outra jornada') +
                                (rivalOk ? '' : ', de outro rival') +
                                (!provisionalOk ? ', sem prova da jornada' : '') +
                                ', utilizador=' + (me || '?') + (selfTeam ? ', equipa=' + selfTeam : '') + ')');
                            if (pair) {
                                selfWarnOpponentName = String(pair.rival || pair.rivalUser || '').trim();
                                if (selfWarnOpponentName) oppSrc = 'pares do matcher';
                            }
                        }
                    }
                    // 5) Última rede: a linha da aba Sync da nossa federação,
                    //    mesmo que a coluna Jornada dela ainda esteja atrás. Sem
                    //    imagem gerada nessa jornada a publicação no painel não
                    //    corre e a linha não avança, mas a coluna K tem o
                    //    adversário. Confirmado pelo utilizador.
                    if (!selfWarnOpponentName && autoMsgSyncRow) {
                        const rowOpp = String(autoMsgSyncRow.rivalE || autoMsgSyncRow.rivalU || '').trim();
                        oppDebug.push('sync servidor (linha da fed, sem filtro de jornada)=' + (rowOpp || '—') +
                            ' (jornada ' + (autoMsgSyncRow.round || '?') + ')');
                        if (rowOpp) {
                            selfWarnOpponentName = rowOpp;
                            oppSrc = 'aba Sync (K) da federação (jornada ' + (autoMsgSyncRow.round || '?') + ')';
                            // Fica guardado para o resto da jornada (a modal
                            // reaparece sem voltar a ler a aba Sync).
                            try { saveRoundRival(sport, round, nextRound.season, autoMsgSyncRow.rivalU, autoMsgSyncRow.rivalE, autoMsgSyncRow.rivalFed); } catch(e) {}
                        }
                    }
                } catch(e) {
                    oppDebug.push('erro=' + (e && e.message ? e.message : e));
                }
                console.log('ZOE AutoMsg: aviso vermelho — adversário da jornada #' + round + ' = ' +
                    (selfWarnOpponentName || '—') + ' | ' + oppDebug.join(' | '));
                // Diagnóstico dos três campos da modal (vai no JSON do log e
                // fica em window.__zoeSelfWarnDiag para ver na consola).
                try {
                window.__zoeSelfWarnDiag = {
                    round: String(round),
                    season: String(nextRound.season || ''),
                    fed: selfWarnFedName || '',
                    rivalFed: selfWarnRivalName || '',
                    rivalFedSrc: selfWarnRivalSrc,
                    rivalFromSyncIgnorado: nextRound.rivalFromSync ? String(nextRound.rivalName || '') : '',
                    opponent: selfWarnOpponentName || '',
                    oppSrc: oppSrc,
                    expectedRivalId: members.expectedRivalId ? String(members.expectedRivalId) : '',
                    pageRivalId: members.clashPageRivalId ? String(members.clashPageRivalId) : '',
                    pageMatchesRound: pageMatchesRound,
                    debug: oppDebug.join(' | ')
                };
                } catch(eDiag) {}
            }
            const showSelfWarn = (when) => {
                if (!selfChallenge || selfChallenge.played) {
                    // Já desafiou: um aviso guardado deixa de fazer sentido (senão
                    // voltava a aparecer ao recarregar, mesmo com o desafio feito).
                    if (selfChallenge && selfChallenge.played) clearSelfWarnPending(sport);
                    if (selfChallenge && selfChallenge.played) {
                        // O aviso ainda pode estar aberto (o desafio foi feito
                        // noutro separador): fecha-o, já não há nada a avisar.
                        try {
                            const avisoAberto = document.querySelector('#zoe-self-challenge-warn');
                            if (avisoAberto) {
                                avisoAberto.remove();
                                console.log('ZOE AutoMsg: aviso vermelho fechado — o próprio já desafiou');
                            }
                        } catch(e) {}
                    }
                    return;
                }
                // Os três campos (nossa federação, federação adversária e
                // adversário) ficam guardados até ao fim da jornada: se esta
                // passagem não os souber ("" por falta de dados na página/Sync),
                // reaproveita-se o que já está guardado para a MESMA jornada, em
                // vez de a modal voltar com "—".
                const guardado = getSelfWarnPending(sport);
                const mesmoRound = !!(guardado && String(guardado.round) === String(round));
                const fedFinal = selfWarnFedName || (mesmoRound ? String(guardado.fedName || '') : '');
                const rivalFinal = selfWarnRivalName || (mesmoRound ? String(guardado.rivalName || '') : '');
                const oppFinal = selfWarnOpponentName || (mesmoRound ? String(guardado.opponentName || '') : '');
                if (mesmoRound && (fedFinal !== selfWarnFedName || rivalFinal !== selfWarnRivalName || oppFinal !== selfWarnOpponentName)) {
                    console.log('ZOE AutoMsg: aviso vermelho — campos em falta reaproveitados do que já estava guardado nesta jornada');
                }
                console.log('ZOE AutoMsg: aviso vermelho — ' + selfChallenge.name + ' ainda não desafiou | fed=' + fedFinal + ' | adversário=' + rivalFinal + ' | quando=' + when);
                showSelfNotChallengedModal(sport, fedFinal, rivalFinal, round, oppFinal);
            };
            const alreadySentUids = getAutoMsgSentManagers(sport, roundInfo);
            const missingBeforeFilter = members.missing.slice();
            let missing = members.missing.filter(m => alreadySentUids.indexOf(m.uid) < 0);
            console.log('ZOE AutoMsg: filtro de já enviados | emFalta=' + members.missing.length + ' | marcados=' + JSON.stringify(alreadySentUids) + ' | removidos=' + JSON.stringify(missingBeforeFilter.filter(m => alreadySentUids.indexOf(m.uid) >= 0).map(m => m.name + '#' + m.uid)) + ' | ficam=' + JSON.stringify(missing.map(m => m.name + '#' + m.uid)));
            // excluir o próprio utilizador ANTES de calcular allMissingUids:
            // caso contrário remaining(2) !== allMissingUids(3) fazia partialSend=true
            // e a jornada nunca era marcada como enviada (a modal reaparecia sempre)
            const selfUserAutoMsg = (typeof detectCurrentUser === 'function' && detectCurrentUser()) || '';
            if (selfUserAutoMsg) {
                const selfKey = normalizeManagerName_(selfUserAutoMsg);
                missing = missing.filter(m => normalizeManagerName_(m.name) !== selfKey);
            }
            const allMissingUids = missing.map(m => m.uid);
            if (selectedUids && selectedUids.length) {
                const sel = new Set(selectedUids);
                missing = missing.filter(m => sel.has(m.uid));
            }
            if (members.missing.length === 0) {
                console.log('ZOE AutoMsg: todos os managers já jogaram, a saltar para a próxima jornada');
                // Não há mensagens a enviar: o aviso ao próprio aparece agora, no
                // horário programado do Lembrete do Desafio.
                showSelfWarn('horário programado');
                await scheduleAutoMessage(sport, round);
                return;
            }
            if (missing.length === 0) {
                showSelfWarn('sem mensagens a enviar');
                if (selectedUids && selectedUids.length) {
                    console.log('ZOE AutoMsg: nenhum manager selecionado, sem envio');
                    await scheduleAutoMessage(sport, round);
                    return;
                }
                console.log('ZOE AutoMsg: todos os managers em falta já receberam mensagem nesta jornada');
                saveAutoMsgSentState(sport, roundInfo);
                await scheduleAutoMessage(sport, round);
                return;
            }
            // LD já enviado noutro dispositivo para esta jornada? Marcar a
            // jornada como enviada (a modal deixa de aparecer aqui) mas manter o
            // aviso vermelho ao próprio, se ele ainda não fez o desafio.
            if (await isSyncLdSent(sport, round)) {
                console.log('ZOE AutoMsg: a aba Sync diz que o LD da jornada #' + round + ' já foi enviado noutro dispositivo — modal não aparece');
                showSelfWarn('LD já enviado noutro dispositivo');
                saveAutoMsgSentState(sport, roundInfo);
                await scheduleAutoMessage(sport, round);
                return;
            }
            const pageInfo = { round: String(round), season: nextRound.season || '', division: nextRound.division || '', rival: nextRound.rivalName || '' };
            autoMsgPageInfo = pageInfo;
            const template = settings.autoMessageTemplate;
            // Only show modal when tab is active and visible
            if (autoMsgTabHidden()) {
                if (fromAuto) releaseAutoMsgLock();
                autoMsgDefer(60000, 'separador em segundo plano antes da modal');
                return;
            }
            // O aviso do próprio pode já estar no ecrã (retomado de um "avisa-me
            // mais tarde" ou de um refresh). As duas modais são independentes:
            // a do lembrete abre por cima do aviso (ver z-index em
            // confirmAutoMessageSend), em vez de ficar invisível por baixo ou de
            // esperar que o aviso seja respondido.
            if (document.getElementById('zoe-self-challenge-warn')) {
                console.log('ZOE AutoMsg: aviso do próprio aberto — a modal do lembrete abre por cima dele');
            }
            const decision = await confirmAutoMessageSend(sport, missing, !!fromAuto, false, autoMsgTiming);
            autoMsgModalAppeared = true;
            autoMsgDecision = decision;
            const fmtDecision = decision === 'defer' ? 'adiar' : (decision === 'cancel' ? 'cancelar' : (decision === false ? 'fechar' : 'enviar'));
            console.log('ZOE AutoMsg: modal de confirmação fechado | decisão:', fmtDecision);
            if (decision === 'defer') {
                console.log('ZOE AutoMsg: adiado 10 minutos, sem enviar');
                // Adiar o LD não adia o aviso ao próprio: ele continua sem
                // desafiar o adversário, por isso o aviso vermelho aparece já
                // (e não daqui a 10 minutos, quando o LD voltar a correr).
                showSelfWarn('adiado 10 minutos');
                // O adiamento à mão manda: tirar o "acordar por foco" que
                // relançava o lembrete 2 s depois de se clicar na página.
                clearAutoMsgWake();
                saveAutoMsgDefer(sport, round, Date.now() + 600000);
                if (window._zoeAutoMsgTimer) clearTimeout(window._zoeAutoMsgTimer);
                window._zoeAutoMsgTimer = setTimeout(() => { executeAutoMessage(sport, true); }, 600000);
                if (window.location.search.includes('p=federations') && window._zoeAutoMsgStatusEl && window._zoeAutoMsgStatusEl.parentNode) {
                    window._zoeAutoMsgStatusEl.textContent = t('automessageDeferred');
                }
                return;
            }
            if (decision === 'cancel') {
                console.log('ZOE AutoMsg: jornada #' + round + ' cancelada pelo utilizador, não volta a disparar nesta jornada');
                // O aviso do próprio é independente do lembrete: cancelar o
                // envio aos restantes managers não o dispensa.
                saveAutoMsgSkipRound(sport, round, nextRound.ts);
                await scheduleAutoMessage(sport, round);
                return;
            }
            if (!decision) {
                console.log('ZOE AutoMsg: envio cancelado pelo utilizador');
                await scheduleAutoMessage(sport, round);
                return;
            }
            const confirmUids = Array.isArray(decision) ? decision : null;
            if (confirmUids) {
                const sel = new Set(confirmUids);
                missing = missing.filter(m => sel.has(m.uid));
                if (missing.length === 0) {
                    console.log('ZOE AutoMsg: nenhum manager selecionado na confirmação, sem envio');
                    await scheduleAutoMessage(sport, round);
                    return;
                }
            }
            // Duplo-check da coluna H ("LD?") da aba Sync imediatamente antes de
            // enviar. A modal pode estar aberta ao mesmo tempo em dois
            // dispositivos: ambos viram LD? vazio, o primeiro a enviar grava
            // Sim e o segundo mandava os mesmos lembretes outra vez. Relendo a
            // folha sem cache aqui, o segundo desiste.
            if (await isSyncLdSent(sport, round)) {
                console.log('ZOE AutoMsg: duplo-check — LD?=Sim na aba Sync (jornada #' + round + ') entretanto; outro dispositivo enviou primeiro, sem envio daqui');
                autoMsgDecision = 'sync-ld';
                saveAutoMsgSentState(sport, roundInfo);
                showAutoMessageSyncSkip(sport);
                showSelfWarn('LD já enviado noutro dispositivo');
                await scheduleAutoMessage(sport, round);
                return;
            }
            const partialSend = !!((selectedUids && selectedUids.length) || (confirmUids && confirmUids.length)) && missing.length !== allMissingUids.length;
            autoMsgPartial = partialSend;
            const managerNames = missing.map(m => m.name).join('\n');
            const sentNow = getAutoMsgSentState(sport, roundInfo);
            if (sentNow && sentNow.round === round) {
                console.log('ZOE AutoMsg: já enviada noutro separador, a reagendar...');
                await scheduleAutoMessage(sport, round);
                return;
            }
            const whitelistUids = new Set(members.all.map(m => m.uid));
            const amsgStatusEl = ensureAutoMsgStatusEl(sport);
            const totalToSend = missing.length;
            autoMsgAttempted = true;
            autoMsgTotal = totalToSend;
            autoMsgSentOk = 0;
            autoMsgFailed = 0;
            autoMsgSuccessNames = [];
            autoMsgFailNames = [];
            // Fila contínua (igual ao Chat): ZOE_MSG_FRAME_POOL_SIZE workers (8) e
            // cada um pega no manager seguinte assim que acaba o seu. O limite de
            // envios simultâneos continua a ser ZOE_MSG_FRAME_POOL_SIZE.
            const autoMsgWorkerCount = Math.min(ZOE_MSG_FRAME_POOL_SIZE, totalToSend);
            const autoMsgJobResults = new Array(totalToSend);
            let autoMsgNextJob = 0;
            let autoMsgFinished = 0;
            let autoMsgAbort = false;
            console.log('ZOE AutoMsg: INÍCIO ENVIO (fila contínua) | total=' + totalToSend + ' | workers=' + autoMsgWorkerCount + ' | paralelismoMáx=' + ZOE_MSG_FRAME_POOL_SIZE + ' | ambiente: ' + zoeEnvInfo());
            const runAutoMsgJob = async (absIdx, m) => {
                const sendFailure = {};
                const sendTrace = {};
                const mT0 = Date.now();
                try {
                    if (!whitelistUids.has(m.uid)) {
                        console.warn('ZOE AutoMsg: ' + m.name + ' não está na lista de membros da federação, a saltar');
                        return { ok: false, name: m.name, uid: m.uid, failure: { stage: 'whitelist', reason: 'Manager não está na lista de membros da federação' }, trace: sendTrace };
                    }
                    if (getAutoMsgSentManagers(sport, roundInfo).indexOf(m.uid) >= 0) {
                        console.log('ZOE AutoMsg: ' + m.name + ' já recebeu mensagem noutro separador, a saltar');
                        return { skipped: true, name: m.name, uid: m.uid, trace: sendTrace };
                    }
                    const msg = buildGuestbookMessage(template, pageInfo, null, '', [], false, null).replace(/\*managers\*/g, managerNames).replace(/\*name\*/g, m.name);
                    autoMsgLastMsg = msg;
                    console.log('ZOE AutoMsg: [CORPO-MENSAGEM] para ' + m.name + ' (bodyLen=' + msg.length + '):\n' + msg);
                    if (!msg || !msg.trim()) {
                        console.warn('ZOE AutoMsg: mensagem vazia para ' + m.name);
                        return { ok: false, name: m.name, uid: m.uid, failure: { stage: 'template', reason: 'Mensagem vazia após renderização do template' }, trace: sendTrace };
                    }
                    console.log('ZOE AutoMsg: paralelo ' + (absIdx + 1) + '/' + totalToSend + ' START | ' + m.name + '#' + m.uid);
                    const ok = await sendPrivateMessageWithRetry(sport, m.name, m.uid, msg, { failure: sendFailure, trace: sendTrace });
                    const mEndedAt = Date.now();
                    console.log('ZOE AutoMsg: paralelo ' + (absIdx + 1) + '/' + totalToSend + ' FIM | ' + m.name + ' | ok=' + ok + ' | duração=' + (mEndedAt - mT0) + 'ms | ' + formatMsgTrace(sendTrace));
                    return { ok: ok, name: m.name, uid: m.uid, failure: sendFailure, trace: sendTrace, startedAt: mT0, endedAt: mEndedAt };
                } catch(e) {
                    const reason = e && e.message ? e.message : String(e);
                    console.error('ZOE AutoMsg: paralelo ' + (absIdx + 1) + '/' + totalToSend + ' EXCEÇÃO | ' + m.name + ' | ' + reason);
                    sendFailure.stage = sendFailure.stage || 'send-exception';
                    sendFailure.reason = sendFailure.reason || reason;
                    sendFailure.trace = sendTrace;
                    return { ok: false, name: m.name, uid: m.uid, failure: sendFailure, trace: sendTrace };
                }
            };
            const autoMsgWorker = async (workerIdx) => {
                // Pequeno desfasamento no arranque para não disparar N pedidos
                // ao MZ no mesmo instante (evita picos e limites anti-flood).
                if (workerIdx > 0) await new Promise(r => setTimeout(r, workerIdx * 350));
                while (!autoMsgAbort) {
                    const idx = autoMsgNextJob;
                    if (idx >= totalToSend) return;
                    autoMsgNextJob++;
                    const m = missing[idx];
                    autoMsgCurrentManager = m;
                    const sentNow2 = getAutoMsgSentState(sport, roundInfo);
                    if (sentNow2 && sentNow2.round === round) {
                        console.log('ZOE AutoMsg: jornada já enviada noutro separador, a abortar envio');
                        autoMsgAbort = true;
                        return;
                    }
                    autoMsgJobResults[idx] = await runAutoMsgJob(idx, m);
                    autoMsgFinished++;
                    if (amsgStatusEl) amsgStatusEl.textContent = t('automessageSending') + ' ' + autoMsgFinished + '/' + totalToSend + '...';
                }
            };
            await Promise.all(Array.from({ length: autoMsgWorkerCount }, (_, wi) => autoMsgWorker(wi)));
            for (const r of autoMsgJobResults) {
                if (!r || r.skipped) continue;
                if (r.ok) {
                    autoMsgSentOk++; autoMsgSuccessNames.push(r.name); markAutoMsgManagerSent(sport, roundInfo, r.uid);
                    // Só as mensagens que saíram entram na janela de envio.
                    if (r.startedAt && (!autoMsgFirstSentAt || r.startedAt < autoMsgFirstSentAt)) autoMsgFirstSentAt = r.startedAt;
                    if (r.endedAt && r.endedAt > autoMsgLastSentAt) autoMsgLastSentAt = r.endedAt;
                } else {
                    autoMsgFailed++; autoMsgFailNames.push(r.name);
                    addAutoMsgFailure(r.failure.stage || 'send', r.failure.reason || 'sendPrivateMessage devolveu false sem motivo', { name: r.name, uid: r.uid }, r.trace || r.failure.trace);
                    console.error('ZOE AutoMsg: FALHOU | ' + r.name + ' | stage=' + (r.failure.stage || 'send') + ' | motivo=' + (r.failure.reason || '(sem motivo)') + ' | ' + formatMsgTrace(r.trace || r.failure.trace));
                }
            }
            if (amsgStatusEl) {
                let txt = t('automessageSent') + autoMsgSentOk + '/' + totalToSend + t('automessageSentCount');
                if (autoMsgFailed > 0) txt += t('automessageFailed') + autoMsgFailed + t('automessageFailedCount');
                amsgStatusEl.textContent = txt;
            }
            autoMsgCurrentManager = null;
            console.log('ZOE AutoMsg: concluído — enviadas = ' + autoMsgSentOk + ', falhadas = ' + autoMsgFailed + (autoMsgLastSentAt ? ' | janela de envio = ' + (autoMsgLastSentAt - (autoMsgFirstSentAt || autoMsgLastSentAt)) + 'ms (1.ª → última mensagem)' : ' | sem mensagens enviadas, duração fica em branco'));
            showAutoMessageResult(sport, autoMsgSentOk, autoMsgFailed, autoMsgSuccessNames, autoMsgFailNames);
            // Depois de avisar os outros managers, avisar o próprio (se ainda não
            // desafiou). Fica por cima da modal de resultado.
            showSelfWarn('depois do envio');
            // Fim do envio para efeitos de duração: o momento em que a modal de
            // resultado aparece. O reagendar que vem a seguir (duas idas à rede)
            // não faz parte do que o utilizador esperou pelo envio.
            autoMsgTiming.resultShownAt = Date.now();
            if (autoMsgFailed === 0 && !partialSend) {
                saveAutoMsgSentState(sport, roundInfo);
            } else {
                console.log('ZOE AutoMsg: houve falhas ou envio parcial, jornada fica por marcar para poder retentar os que faltam');
            }
            await scheduleAutoMessage(sport, round);
        } catch(e) {
            autoMsgError = e && e.message ? e.message : String(e);
            addAutoMsgFailure('auto-exception', autoMsgError, autoMsgCurrentManager);
            console.error('ZOE AutoMsg: erro ao enviar:', autoMsgError);
            await scheduleAutoMessage(sport).catch(function(err) { console.log('ZOE AutoMsg: erro ao reagendar:', err); });
        } finally {
            window.__zoeAutoMsgSendInFlight = false;
            if (fromAuto) releaseAutoMsgLock();
            if (autoMsgAttempted || autoMsgError || autoMsgEarlyError || autoMsgModalAppeared) {
                try {
                    const autoMsgStatus = autoMsgError ? 'error' : autoMsgEarlyError ? 'error' : (autoMsgDecision === 'defer') ? 'defered' : (autoMsgDecision === 'sync-ld') ? 'skipped-sync' : (autoMsgDecision === 'cancel' || autoMsgDecision === false) ? 'cancelled' : ((autoMsgAttempted && autoMsgFailed > 0 && autoMsgSentOk === 0) ? 'error' : ((autoMsgFailures.length > 0 || autoMsgFailed > 0 || autoMsgPartial) ? 'partial' : 'done'));
                    const autoMsgPrimaryError = autoMsgError || (autoMsgFailures[0] ? autoMsgFailures[0].reason : null);
                    const autoMsgEntries = zoeLogEntriesFor(autoMsgLogStartSeq);
                    // A espera na modal conta desde o pedido de confirmação
                    // (requestedAt), não desde a abertura da modal: com a aba
                    // escondida a modal só aparece quando o utilizador volta.
                    const autoMsgModalWaitMs = userWaitMsFromTiming(autoMsgTiming);
                    // Duração (coluna L) = tempo que o lembrete levou a enviar as
                    // mensagens: da 1.ª mensagem até a última ficar confirmada.
                    // Sem envio (adiar, cancelar, LD já enviado, fechar), ou se
                    // todas falharem, fica em branco — antes contava também o
                    // arranque, a leitura da Sync e a espera na modal, e apareciam
                    // "9s" mesmo sem uma única mensagem enviada.
                    const autoMsgDurationMs = (autoMsgSentOk > 0 && autoMsgLastSentAt)
                        ? Math.max(0, autoMsgLastSentAt - (autoMsgFirstSentAt || autoMsgLastSentAt))
                        : '';
                    // Lembrete do Desafio usado: registar na aba Sync (LD? = Sim).
                    if (autoMsgAttempted && autoMsgRound) {
                        const syncFedId = getFedIdStorage()[sport] || getOurFedId() || '';
                        void postSyncEvent({
                            sport: sport,
                            fedId: syncFedId,
                            fedName: (typeof extractOurFedName === 'function' ? extractOurFedName(syncFedId || null, sport) : ''),
                            round: autoMsgRound,
                            rivalFed: autoMsgRivalFedName || '',
                            rival: (autoMsgPageInfo && autoMsgPageInfo.rival) || '',
                            ld: true,
                            source: 'reminder'
                        });
                    }
                    void sendClashDiagnosticLog({
                        version: SCRIPT_VERSION,
                        timestamp: new Date().toISOString(),
                        username: detectCurrentUser() || '',
                        sport: sport,
                        ourId: (typeof getOurFedId === 'function' ? getOurFedId() : null),
                        rivalId: autoMsgRivalId,
                        fedName: extractOurFedName((getFedIdStorage()[sport] || getOurFedId() || null), sport),
                        autoRun: !!fromAuto,
                        trigger: fromAuto ? 'auto' : 'manual',
                        outcome: autoMsgStatus,
                        pageInfo: autoMsgPageInfo,
                        language: getLanguage(),
                        image: { generated: false, plain: false, stats: false, urlPlain: null, urlStats: null },
                        guestbookPosted: null,
                        chat: { status: 'not-attempted' },
                        autoMessage: {
                            attempted: autoMsgAttempted,
                            status: autoMsgStatus,
                            round: autoMsgRound,
                            season: (autoMsgPageInfo && autoMsgPageInfo.season) || '',
                            total: autoMsgTotal,
                            sent: autoMsgSentOk,
                            failed: autoMsgFailed,
                            successNames: autoMsgSuccessNames,
                            failNames: autoMsgFailNames,
                            failures: autoMsgFailures,
                            partialSend: autoMsgPartial,
                            fromAuto: !!fromAuto,
                            selectedUids: (selectedUids && selectedUids.length) ? selectedUids : null,
                            error: autoMsgPrimaryError,
                            msgBody: autoMsgLastMsg
                        },
                        failures: autoMsgFailures,
                        failureSummary: formatFailureSummary(autoMsgFailures, autoMsgPrimaryError),
                        error: autoMsgPrimaryError,
                        modalShown: autoMsgModalAppeared,
                        decision: autoMsgDecision,
                        durationMs: autoMsgDurationMs,
                        timings: { autoMessage: autoMsgDurationMs, modalWaitMs: autoMsgModalWaitMs },
                        userAgent: navigator.userAgent,
                        pageUrl: location.href,
                        entries: autoMsgEntries
                    });
                } catch(logErr) {
                    console.warn('ZOE AutoMsg: erro ao preparar log remoto:', logErr && logErr.message ? logErr.message : logErr);
                }
            }
        }
    }

    async function testChatMessages(sport) {
        // teste sem envio: mostra as mensagens exatas que o Chat enviaria a cada manager
        const settings = getClashSettings(sport);
        const template = settings.chatTemplate;
        const doc = document;
        const esc = (n) => String(n || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
        const overlay = doc.createElement('div');
        overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;z-index:10000001;background:rgba(0,0,0,0.6);display:flex;align-items:center;justify-content:center';
        const box = doc.createElement('div');
        box.style.cssText = 'background:#1a1a2e;border:2px solid #ff9800;border-radius:10px;padding:16px 10px;font-family:Arial,sans-serif;color:#eee;font-size:12px;width:90%;max-width:560px;max-height:85vh;overflow-y:auto;box-shadow:0 4px 24px rgba(0,0,0,0.7)';
        box.innerHTML = '<div style="display:flex;align-items:center;margin-bottom:12px;position:relative"><b style="font-size:14px;color:#ff9800;width:100%;text-align:center">Pré-vizualização do Chat (sem envio)</b><span id="zoe-chat-test-x" style="cursor:pointer;font-size:16px;color:#999;position:absolute;right:0;top:0">&times;</span></div>';
        box.innerHTML += '<div id="zoe-chat-test-body" style="font-size:12px;color:#888">A preparar pré-vizualização...</div>';
        overlay.appendChild(box);
        doc.body.appendChild(overlay);
        const close = () => overlay.remove();
        box.querySelector('#zoe-chat-test-x').onclick = close;
        overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(); });
        const body = box.querySelector('#zoe-chat-test-body');
        try {
            if (!template || !template.trim()) {
                body.innerHTML = '<div style="color:#f44336">Escreve o template do Chat antes de testar.</div>';
                return;
            }
            const nextRound = await fetchNextRoundData(sport);
            if (!nextRound) {
                body.innerHTML = '<div style="color:#f44336">Não foi possível obter os dados da jornada.</div>';
                return;
            }
            const members = await fetchChatTargetManagers(sport, nextRound);
            if (!members || !members.length) {
                body.innerHTML = '<div style="color:#f44336">Nenhum manager detetado. Estás na página correta do ManagerZone?</div>';
                return;
            }
            // obter os dados dos confrontos (statsxente) tal como no fluxo real
            let eloRows = [];
            try {
                const ids = deriveClashFedIds(nextRound);
                const ourId = ids.ourId || getOurFedId();
                const rivalId = ids.rivalId || (nextRound.rivalId || null);
                console.log('ZOE Chat: [teste] IDs para statsxente — ourId=' + ourId + ', rivalId=' + rivalId);
                if (ourId && rivalId) {
                    const now = Date.now();
                    const thirtyDaysAgo = now - (30 * 24 * 60 * 60 * 1000);
                    const apiUrl = 'https://statsxente.com/MZ1/Functions/loadClashMatcher.php?fid=' + ourId + '&fid1=' + rivalId + '&idioma=PORTUGUES&divisa=EUR&sport=' + sport + '&type=' + settings.clashType + '&start_date=' + thirtyDaysAgo + '&final_date=' + now + '&limit=3&teams_offered=' + (settings.clashType === 'offer' ? settings.teamsOffered : 0);
                    const tableHtml = await new Promise((resolve) => {
                        GM_xmlhttpRequest({
                            method: 'GET', url: apiUrl, timeout: 15000,
                            onload: (r) => resolve(r.responseText || ''),
                            onerror: () => resolve(''), ontimeout: () => resolve('')
                        });
                    });
                    console.log('ZOE Chat: [teste] resposta statsxente length = ' + (tableHtml ? tableHtml.length : 0));
                    eloRows = parseClashMatchupTable(tableHtml);
                    console.log('ZOE Chat: [teste] confrontos statsxente = ' + eloRows.length);
                } else {
                    console.warn('ZOE Chat: [teste] sem IDs para statsxente (ourId=' + ourId + ', rivalId=' + rivalId + ')');
                }
            } catch(e) {
                console.warn('ZOE Chat: [teste] sem dados de confrontos:', e.message);
            }
            const pageInfo = { round: String(nextRound.round), season: nextRound.season || '', division: nextRound.division || '', rival: nextRound.rivalName || '' };
            const managerNames = members.map(m => m.name).join('\n');
            let html = '<div style="margin-bottom:8px;color:#eee">Enviaria a <b>' + members.length + '</b> manager(s):</div>';
            let withRow = 0, withoutRow = 0;
            for (const m of members) {
                const row = (eloRows || []).find(r => r.user === m.name);
                if (row) withRow++; else withoutRow++;
                const msg = buildChatMessage(template, pageInfo, row, m.name, managerNames);
                html += '<div style="background:#16213e;border:1px solid #555;border-radius:6px;padding:6px 8px;margin-bottom:6px">';
                html += '<div style="color:#ffc107;font-weight:bold;margin-bottom:4px">→ ' + esc(m.name) + (m.team ? ' (' + esc(m.team) + ')' : '') + (row ? '' : ' <span style="color:#f44336;font-weight:normal">(sem confronto detetado — códigos *user* vazios)</span>') + '</div>';
                html += '<pre style="white-space:pre-wrap;word-break:break-word;margin:0;font-size:11px;color:#ddd;font-family:Consolas,monospace">' + esc(msg) + '</pre>';
                html += '</div>';
            }
            html += '<div style="font-size:11px;color:#888;margin-top:8px">Managers com confronto na statsxente: <b>' + withRow + '</b> | sem confronto: <b>' + withoutRow + '</b>. Isto é apenas um teste — nenhuma mensagem foi enviada.</div>';
            body.innerHTML = html;
            console.log('ZOE Chat: [teste] pré-visualização gerada para', members.length, 'managers (sem envio)');
        } catch(e) {
            console.error('ZOE Chat: [teste] erro:', e.message);
            body.innerHTML = '<div style="color:#f44336">Erro no teste: ' + esc(e.message) + '</div>';
        }
    }

    async function executeChatSend(sport, pageInfo, eloRows, ourId) {
        const t0 = Date.now();
        const runId = 'chat-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
        const log = (msg) => console.log('ZOE Chat[' + runId + ']: ' + msg);
        const warn = (msg) => console.warn('ZOE Chat[' + runId + ']: ' + msg);
        const failures = [];
        let currentTarget = null;
        // Tempo com a modal de confirmação aberta (pausa do utilizador).
        // Fica fora do try para também ser descontado em caso de erro.
        let chatModalWaitMs = 0;
        const addFailure = (stage, reason, member, trace) => {
            const item = { stage: stage, reason: String(reason || 'Falha desconhecida') };
            if (member) { item.name = member.name; item.uid = member.uid; }
            if (trace) item.trace = trace;
            failures.push(item);
            return item;
        };
        const settings = getClashSettings(sport);
        log('START | sport=' + sport + ' | pageInfo=' + JSON.stringify(pageInfo || null) + ' | ourId=' + ourId + ' | chatToManagers=' + !!settings.chatToManagers + ' | templateLen=' + String(settings.chatTemplate || '').length + ' | inFlight=' + !!window.__zoeChatSendInFlight + ' | visibility=' + document.visibilityState);
        if (!settings.chatToManagers || !(settings.chatTemplate && settings.chatTemplate.trim())) {
            log('desativado (checkbox ou template vazio)');
            return { status: 'disabled' };
        }
        if (window.__zoeChatSendInFlight) {
            log('envio já em curso noutro processo, a ignorar para evitar duplicados/ordem trocada');
            return { status: 'in-flight' };
        }
        window.__zoeChatSendInFlight = true;
        try {
            const tr = Date.now();
            const nextRound = await fetchNextRoundData(sport);
            log('fetchNextRoundData em ' + (Date.now() - tr) + 'ms → ' + (nextRound ? JSON.stringify({ round: nextRound.round, ts: nextRound.ts, season: nextRound.season, division: nextRound.division, rivalId: nextRound.rivalId, rivalName: nextRound.rivalName }) : 'null'));
            const round = pageInfo && pageInfo.round ? parseInt(pageInfo.round, 10) : (nextRound ? nextRound.round : null);
            if (!round) {
                warn('sem jornada, abortar envio');
                addFailure('round', 'Sem jornada para enviar mensagens');
                return { status: 'no-round', failures: failures };
            }
            const roundInfo = {
                round: round,
                season: (nextRound && nextRound.season) || (pageInfo && pageInfo.season) || '',
                division: (nextRound && nextRound.division) || (pageInfo && pageInfo.division) || '',
                ts: (nextRound && nextRound.ts) || 0
            };
            const sent = getChatSentState(sport, roundInfo);
            log('round=' + round + ' | sentState=' + JSON.stringify(sent) + ' | alreadySentUids=' + JSON.stringify(getChatSentManagers(sport, roundInfo)));
            if (sent && sent.round === round) {
                log('mensagens já enviadas nesta jornada #' + round + ', sem novo envio');
                return { status: 'already-sent', round: round };
            }
            const tm = Date.now();
            const members = await fetchChatTargetManagers(sport, nextRound);
            log('fetchChatTargetManagers em ' + (Date.now() - tm) + 'ms → ' + (members ? members.length : 0) + ' managers' + (members && members.length ? ' | ' + JSON.stringify(members.slice(0, 20).map(m => ({ uid: m.uid, name: m.name, team: m.team, isMain: !!m.isMain }))) : ''));
            if (!members || !members.length) {
                warn('sem managers detetados, sem envio');
                addFailure('members', 'Sem managers detetados para envio');
                return { status: 'no-members', failures: failures };
            }
            const selfUser = (typeof detectCurrentUser === 'function' ? detectCurrentUser() : '') || '';
            const selfKey = selfUser.toLowerCase();
            const eligibleMembers = selfKey ? members.filter(m => String(m.name || '').toLowerCase() !== selfKey) : members.slice();
            log('selfUser=' + (selfUser || '?') + ' | eligibleMembers=' + eligibleMembers.length + (eligibleMembers.length !== members.length ? ' | removido o próprio manager' : ''));
            if (!eligibleMembers.length) {
                log('sem managers além do próprio utilizador, sem envio');
                return { status: 'all-sent', round: round, skippedSelf: true };
            }
            const alreadySentUids = getChatSentManagers(sport, roundInfo);
            let targets = eligibleMembers.filter(m => alreadySentUids.indexOf(m.uid) < 0);
            log('targets após alreadySent=' + targets.length + ' | ' + JSON.stringify(targets.map(m => m.name + '#' + m.uid)));
            if (!targets.length) {
                log('todos os managers já receberam a mensagem nesta jornada');
                return { status: 'all-sent', round: round };
            }
            const tc = Date.now();
            const chatTiming = {};
            const decision = await confirmAutoMessageSend(sport, targets, false, true, chatTiming);
            // Se houve clique em "Enviar", a pausa termina nesse instante;
            // caso contrário (cancelar/fechar), termina quando a modal fecha.
            chatModalWaitMs = userWaitMsFromTiming(chatTiming);
            log('confirmAutoMessageSend em ' + (Date.now() - tc) + 'ms → ' + JSON.stringify(decision) + ' | esperaModal=' + chatModalWaitMs + 'ms');
            if (decision === 'defer' || decision === 'cancel' || !decision) {
                log('envio cancelado pelo utilizador');
                return { status: 'cancelled', reason: 'Envio de mensagens privadas cancelado pelo utilizador', modalWaitMs: chatModalWaitMs };
            }
            const confirmUids = Array.isArray(decision) ? decision : null;
            if (confirmUids) {
                const sel = new Set(confirmUids);
                targets = targets.filter(m => sel.has(m.uid));
                log('targets após confirmação=' + targets.length + ' | ' + JSON.stringify(targets.map(m => m.name + '#' + m.uid)));
                if (!targets.length) {
                    log('nenhum manager selecionado na confirmação, sem envio');
                    return { status: 'none-selected', round: round, reason: 'Nenhum manager selecionado para envio', modalWaitMs: chatModalWaitMs };
                }
            }
            const managerNames = targets.map(m => m.name).join('\n');
            const whitelistUids = new Set(members.map(m => m.uid));
            const chatStatusEl = document.getElementById('zoe-status');
            const totalToSend = targets.length;
            let sentOk = 0, failed = 0;
            const successNames = [], failNames = [];
            log('INÍCIO ENVIO | total=' + totalToSend + ' | managerNamesLen=' + managerNames.length + ' | whitelist=' + whitelistUids.size);
            // Fila contínua: arrancam ZOE_MSG_FRAME_POOL_SIZE workers (8) e cada um
            // pega no manager seguinte assim que acaba o seu, em vez de esperar que
            // todo o lote termine. O teto de envios simultâneos mantém-se nesse
            // valor — só deixa de haver espera pelos managers mais lentos do lote.
            const workerCount = Math.min(ZOE_MSG_FRAME_POOL_SIZE, totalToSend);
            const jobResults = new Array(totalToSend);
            let nextJob = 0;
            let finishedJobs = 0;
            log('INÍCIO ENVIO (fila contínua) | total=' + totalToSend + ' | workers=' + workerCount + ' | paralelismoMáx=' + ZOE_MSG_FRAME_POOL_SIZE + ' | ambiente: ' + zoeEnvInfo());
            const runJob = async (idx, m) => {
                const mt = Date.now();
                const sendFailure = {};
                const sendTrace = {};
                try {
                    log('manager ' + (idx + 1) + '/' + totalToSend + ' START | ' + m.name + '#' + m.uid + ' | isMain=' + !!m.isMain + ' | team=' + (m.team || ''));
                    if (!whitelistUids.has(m.uid)) {
                        warn('manager ' + (idx + 1) + ' | ' + m.name + ' não está na lista de membros da federação, a saltar');
                        return { ok: false, name: m.name, uid: m.uid, failure: { stage: 'whitelist', reason: 'Manager não está na lista de membros da federação' }, trace: sendTrace };
                    }
                    if (getChatSentManagers(sport, roundInfo).indexOf(m.uid) >= 0) {
                        log('manager ' + (idx + 1) + ' | ' + m.name + ' já recebeu mensagem noutro separador, a saltar');
                        return { skipped: true, name: m.name, uid: m.uid, trace: sendTrace };
                    }
                    const row = (eloRows || []).find(r => r.user === m.name);
                    log('manager ' + (idx + 1) + ' | rowMatch=' + (row ? 'sim' : 'não') + ' | eloRows=' + ((eloRows || []).length));
                    const msg = buildChatMessage(settings.chatTemplate, pageInfo, row, m.name, managerNames);
                    log('manager ' + (idx + 1) + ' | mensagem len=' + String(msg || '').length + ' | linhas=' + String(msg || '').split(/\r?\n/).filter(l => l.trim()).length + ' | primeira="' + String(msg || '').split(/\r?\n/)[0].slice(0, 100) + '"');
                    if (!msg || !msg.trim()) {
                        warn('manager ' + (idx + 1) + ' | mensagem vazia para ' + m.name);
                        return { ok: false, name: m.name, uid: m.uid, failure: { stage: 'template', reason: 'Mensagem vazia após renderização do template' }, trace: sendTrace };
                    }
                    const ok = await sendPrivateMessageWithRetry(sport, m.name, m.uid, msg, { runId: runId, index: idx + 1, total: totalToSend, failure: sendFailure, trace: sendTrace });
                    log('manager ' + (idx + 1) + ' FIM | ' + m.name + ' | ok=' + ok + ' | duração=' + (Date.now() - mt) + 'ms | ' + formatMsgTrace(sendTrace));
                    return { ok: ok, name: m.name, uid: m.uid, failure: sendFailure, trace: sendTrace };
                } catch(e) {
                    const reason = e && e.message ? e.message : String(e);
                    console.error('ZOE Chat[' + runId + ']: manager ' + (idx + 1) + ' EXCEÇÃO | ' + m.name + ' | ' + reason);
                    sendFailure.stage = sendFailure.stage || 'send-exception';
                    sendFailure.reason = sendFailure.reason || reason;
                    sendFailure.trace = sendTrace;
                    return { ok: false, name: m.name, uid: m.uid, failure: sendFailure, trace: sendTrace };
                }
            };
            const worker = async (workerIdx) => {
                // Pequeno desfasamento no arranque para não disparar N pedidos
                // ao MZ no mesmo instante (evita picos e limites anti-flood).
                if (workerIdx > 0) await new Promise(r => setTimeout(r, workerIdx * 350));
                while (true) {
                    const idx = nextJob;
                    if (idx >= totalToSend) return;
                    nextJob++;
                    const m = targets[idx];
                    currentTarget = m;
                    jobResults[idx] = await runJob(idx, m);
                    finishedJobs++;
                    if (chatStatusEl) chatStatusEl.textContent = t('chatSendingProgress') + ' ' + finishedJobs + t('chatSendingOf') + totalToSend + '...';
                }
            };
            await Promise.all(Array.from({ length: workerCount }, (_, wi) => worker(wi)));
            for (const r of jobResults) {
                if (!r) continue;
                if (r.skipped) continue;
                if (r.ok) {
                    sentOk++; successNames.push(r.name); markChatManagerSent(sport, roundInfo, r.uid);
                    log('manager ' + r.name + ' | markChatManagerSent(' + r.uid + ') → ' + JSON.stringify(getChatSentManagers(sport, roundInfo)));
                } else {
                    failed++; failNames.push(r.name);
                    addFailure(r.failure.stage || 'send', r.failure.reason || 'sendPrivateMessage devolveu false sem motivo', { name: r.name, uid: r.uid }, r.trace || r.failure.trace);
                    console.error('ZOE Chat[' + runId + ']: manager ' + r.name + ' FALHOU | stage=' + (r.failure.stage || 'send') + ' | motivo=' + (r.failure.reason || '(sem motivo)') + ' | ' + formatMsgTrace(r.trace || r.failure.trace));
                }
            }
            if (chatStatusEl) {
                let txt = 'Enviadas ' + sentOk + '/' + totalToSend + ' mensagens';
                if (failed > 0) txt += ' (' + failed + ' falharam)';
                chatStatusEl.textContent = txt;
            }
            currentTarget = null;
            // Nenhum painel de conversa deve ficar aberto depois do lote.
            try {
                const sentUids = jobResults.filter(function(r) { return r && r.uid; }).map(function(r) { return r.uid; });
                await closeLeftoverMessengerDialogs(sentUids, 'ZOE Chat[' + runId + ']');
            } catch(e) {
                console.warn('ZOE Chat[' + runId + ']: erro na limpeza de painéis: ' + (e && e.message ? e.message : e));
            }
            log('FIM ENVIO | enviadas=' + sentOk + ' | falhadas=' + failed + ' | success=' + JSON.stringify(successNames) + ' | fail=' + JSON.stringify(failNames) + ' | total=' + (Date.now() - t0) + 'ms');
            showAutoMessageResult(sport, sentOk, failed, successNames, failNames);
            if (failed === 0 && sentOk > 0) {
                saveChatSentState(sport, roundInfo);
                log('saveChatSentState(' + round + ') guardado');
            } else {
                log('houve falhas, jornada fica por marcar para poder retentar os que faltam');
            }
            return { status: 'done', round: round, total: totalToSend, sent: sentOk, failed: failed, successNames: successNames, failedNames: failNames, failures: failures, modalWaitMs: chatModalWaitMs, reason: sentOk === 0 ? 'Nenhuma mensagem privada enviada nesta tentativa' : null };
        } catch(e) {
            console.error('ZOE Chat[' + runId + ']: ERRO FATAL: ' + (e && e.stack ? e.stack : e));
            const message = e && e.message ? e.message : String(e);
            addFailure('chat-exception', message, currentTarget);
            return { status: 'error', message: message, failures: failures, modalWaitMs: chatModalWaitMs };
        } finally {
            window.__zoeChatSendInFlight = false;
            log('finally | inFlight=false | duração total=' + (Date.now() - t0) + 'ms');
        }
    }

    function showChatTestNotice(message) {
        const overlay = document.createElement('div');
        overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;z-index:10000006;background:rgba(0,0,0,0.5);display:flex;align-items:center;justify-content:center';
        const modal = document.createElement('div');
        modal.style.cssText = 'background:#1a1a2e;border:2px solid #f44336;border-radius:10px;padding:16px 10px;font-family:Arial,sans-serif;color:#eee;font-size:13px;width:85%;max-width:420px;box-shadow:0 4px 24px rgba(0,0,0,0.7)';
        modal.innerHTML = '<div style="text-align:center;margin-bottom:12px"><b style="font-size:14px;color:#f44336">Teste de Chat</b></div><div style="font-size:12px;color:#ddd;line-height:1.5">' + String(message || '') + '</div><div style="display:flex;justify-content:flex-end;margin-top:12px"><button id="zoe-chat-test-notice-ok" style="background:#f44336;color:#fff;border:none;padding:6px 16px;border-radius:4px;cursor:pointer;font-size:12px">OK</button></div>';
        overlay.appendChild(modal);
        document.body.appendChild(overlay);
        const close = () => overlay.remove();
        modal.querySelector('#zoe-chat-test-notice-ok').onclick = close;
        overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(); });
    }

    function runSingleChatTest() {
        if (window.__zoeChatTestInFlight) {
            showChatTestNotice('Já está um teste de chat em curso.');
            return;
        }
        if (window.__zoeChatSendInFlight || window.__zoeAutoMsgSendInFlight || startClashScreenshotFlow._running) {
            showChatTestNotice('Já existe um processo em curso (imagem, auto-mensagem ou chat). Tenta novamente quando terminar.');
            return;
        }
        window.__zoeChatTestInFlight = true;
        const doc = document;
        const sport = detectCurrentSport();
        const target = getChatTestTarget();
        const targetUid = target.uid;
        const targetName = target.name;
        const targetInfo = targetName + ' (uid ' + targetUid + ')';
        const message = 'Teste Chat';
        const runId = 'chat-test-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
        const startedAt = Date.now();
        const startSeq = zoeLogSeq;
        const accent = getSportAccent(sport);
        const overlay = doc.createElement('div');
        overlay.id = 'zoe-chat-test-overlay';
        overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;z-index:10000006;background:rgba(0,0,0,0.55);display:flex;align-items:center;justify-content:center';
        const modal = doc.createElement('div');
        modal.style.cssText = 'background:#1a1a2e;border:2px solid ' + accent + ';border-radius:10px;padding:16px 10px;font-family:Arial,sans-serif;color:#eee;font-size:13px;width:85%;max-width:440px;max-height:80vh;overflow-y:auto;box-shadow:0 4px 24px rgba(0,0,0,0.7)';
        modal.innerHTML = '<div style="display:flex;align-items:center;margin-bottom:12px;position:relative"><b id="zoe-chat-test-title" style="font-size:14px;color:' + accent + ';width:100%;text-align:center">Teste de Chat</b><span id="zoe-chat-sendtest-x" style="cursor:pointer;font-size:16px;color:#999;position:absolute;right:0;top:0">&times;</span></div>';
        modal.innerHTML += '<div id="zoe-chat-sendtest-body" style="font-size:12px;color:#ddd;line-height:1.5">A enviar <b>"Teste Chat"</b> para <b>' + targetName + '</b> (uid ' + targetUid + ')...</div>';
        modal.innerHTML += '<div id="zoe-chat-test-log" style="font-size:11px;color:#888;margin-top:8px"></div>';
        modal.innerHTML += '<div id="zoe-chat-test-actions" style="display:none;justify-content:flex-end;align-items:center;margin-top:12px"><button id="zoe-chat-test-ok" style="background:' + accent + ';color:#fff;border:none;padding:6px 16px;border-radius:4px;cursor:pointer;font-size:12px">OK</button></div>';
        overlay.appendChild(modal);
        doc.body.appendChild(overlay);
        const close = () => overlay.remove();
        modal.querySelector('#zoe-chat-sendtest-x').onclick = close;
        overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(); });
        const body = modal.querySelector('#zoe-chat-sendtest-body');
        const logEl = modal.querySelector('#zoe-chat-test-log');
        const actions = modal.querySelector('#zoe-chat-test-actions');
        const okBtn = modal.querySelector('#zoe-chat-test-ok');
        okBtn.onclick = close;
        const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
        (async () => {
            let ok = false;
            let error = null;
            const sendFailure = {};
            try {
                console.log('ZOE Chat Test[' + runId + ']: START | currentUser=' + (detectCurrentUser() || '?') + ' | target=' + targetName + '#' + targetUid + ' | url=https://www.managerzone.com/?p=profile&uid=' + targetUid + ' | message="' + message + '"');
                ok = await sendPrivateMessage(sport, targetName, targetUid, message, { runId: runId, index: 1, total: 1, failure: sendFailure });
                console.log('ZOE Chat Test[' + runId + ']: FIM | ok=' + ok + ' | duração=' + (Date.now() - startedAt) + 'ms');
            } catch(e) {
                error = e && e.stack ? e.stack : (e && e.message ? e.message : String(e));
                console.error('ZOE Chat Test[' + runId + ']: ERRO: ' + error);
            } finally {
                window.__zoeChatTestInFlight = false;
            }
            const color = ok ? '#4caf50' : '#f44336';
            body.innerHTML = ok
                ? '<div style="color:#4caf50;font-weight:bold;margin-bottom:6px">Mensagem enviada com sucesso.</div><div style="color:#bbb">Destino: ' + targetInfo + '<br>Mensagem: "Teste Chat"</div>'
                : '<div style="color:#f44336;font-weight:bold;margin-bottom:6px">Falha ao enviar a mensagem.</div><div style="color:#bbb">Destino: ' + targetInfo + '<br>Mensagem: "Teste Chat"</div>' + (error ? '<div style="color:#f44336;font-size:11px;margin-top:8px;white-space:pre-wrap">' + esc(error.slice(0, 800)) + '</div>' : '');
            modal.style.borderColor = color;
            const titleEl = modal.querySelector('#zoe-chat-test-title');
            if (titleEl) titleEl.style.color = color;
            actions.style.display = 'flex';
            try {
                const pageInfo = (typeof extractClashPageInfo === 'function' ? extractClashPageInfo() : null) || null;
                const testError = ok ? null : (sendFailure.reason || error || 'Falha no teste de chat');
                const testFailures = ok ? [] : [{ stage: sendFailure.stage || 'test-chat', reason: testError, name: targetName, uid: targetUid }];
                const payload = {
                    version: SCRIPT_VERSION,
                    timestamp: new Date().toISOString(),
                    username: detectCurrentUser() || '',
                    sport: sport,
                    ourId: (typeof getOurFedId === 'function' ? getOurFedId() : null),
                    rivalId: null,
                    fedName: '',
                    autoRun: false,
                    outcome: ok ? 'completed' : 'error',
                    pageInfo: pageInfo,
                    language: getLanguage(),
                    test: true,
                    image: { generated: false, plain: false, stats: false, urlPlain: null, urlStats: null },
                    guestbookPosted: null,
                    chat: { status: ok ? 'done' : 'error', test: true, targetUid: targetUid, targetName: targetName, message: message, sent: ok ? 1 : 0, failed: ok ? 0 : 1, failures: testFailures },
                    failures: testFailures,
                    failureSummary: formatFailureSummary(testFailures, testError),
                    error: testError,
                    timings: { testChat: Date.now() - startedAt },
                    userAgent: navigator.userAgent,
                    pageUrl: location.href,
                    entries: zoeLogEntriesFor(startSeq)
                };
                logEl.textContent = 'A enviar log para o Sheets...';
                void sendClashDiagnosticLog(payload).then(sent => {
                    logEl.textContent = sent ? 'Log enviado para o Sheets.' : 'O envio do log para o Sheets falhou.';
                    logEl.style.color = sent ? '#4caf50' : '#f44336';
                    console.log('ZOE Chat Test[' + runId + ']: log remoto ' + (sent ? 'enviado' : 'NÃO enviado'));
                });
            } catch(e) {
                logEl.textContent = 'Erro ao preparar o log: ' + (e && e.message ? e.message : e);
                logEl.style.color = '#f44336';
                console.warn('ZOE Chat Test[' + runId + ']: erro ao preparar log remoto: ' + (e && e.message ? e.message : e));
            }
        })();
    }

    // --- Nome do rival na janela "Desafio" ---
    // A janela que abre no botão "Desafio" só pergunta a táctica e "Comprar";
    // não diz contra quem é. O botão está na mesma linha do nome da equipa
    // adversária, por isso guardamos esse nome no clique e escrevemo-lo por
    // cima de "Escolhe a tua táctica:" assim que a janela aparecer.
    const CLASH_RIVAL_HINT_TTL_MS = 60000;
    const CLASH_RIVAL_HINT_POLL_MS = 150;
    const CLASH_RIVAL_HINT_MAX_MS = 45000;
    const CLASH_RIVAL_HINT_GRACE_MS = 15000;

    function clashRivalHintName() {
        const hint = window.__zoeClashRivalHint;
        if (!hint || !hint.name) return '';
        if (Date.now() - (hint.ts || 0) > CLASH_RIVAL_HINT_TTL_MS) return '';
        return hint.name;
    }

    // Vista escolhida na tabela do Clash. O MZ alterna "Usernames"/"Nomes das
    // equipas" com #name_toggle: o .handle fica com "on" na vista das equipas
    // (a etiqueta "Nomes das equipas" está do lado do switch ligado) e com
    // "off" na dos usernames — confirmado nas páginas guardadas do Clash.
    function clashNameToggleView() {
        let handle = null;
        try { handle = document.querySelector('#name_toggle .handle'); } catch(e) { handle = null; }
        if (!handle || !handle.classList) return '';
        if (handle.classList.contains('on')) return 'team';
        if (handle.classList.contains('off')) return 'user';
        return '';
    }

    // Os nomes do adversário na linha: o primeiro de cada tipo, na ordem do DOM
    // (a linha pode ter também o nome do nosso membro que já desafiou).
    function clashRowRivalNames(row) {
        const out = { team: '', user: '', teamVisible: false, userVisible: false };
        if (!row || !row.querySelectorAll) return out;
        let els = [];
        try { els = Array.from(row.querySelectorAll('a.team-name, .team-name, a.username, .username')); } catch(e) { els = []; }
        for (const el of els) {
            if (el.childElementCount) continue;
            const txt = String(el.textContent || '').replace(/\s+/g, ' ').trim();
            if (!txt) continue;
            const isUser = !!(el.classList && el.classList.contains('username'));
            const isTeam = !!(el.classList && el.classList.contains('team-name'));
            if (!isUser && !isTeam) continue;
            const visible = clashHintIsVisible(el);
            if (isUser) {
                if (!out.user) out.user = txt;
                if (visible) out.userVisible = true;
            } else {
                if (!out.team) out.team = txt;
                if (visible) out.teamVisible = true;
            }
        }
        return out;
    }

    // Completa o nome em falta com o que o script já sabe (aba Sync e pares do
    // matcher): username → equipa e equipa → username. Sem isto, quando a vista
    // mostra o username e a linha não tem o nome da equipa (ou ao contrário),
    // a janela ficava sem nome nenhum.
    function clashNameFromKnownPairs(team, user) {
        const t = clashNormName(team);
        const u = clashNormName(user);
        if (!t && !u) return '';
        const list = [];
        try {
            const sync = getSyncClashPair(detectCurrentSport());
            if (sync) list.push(sync);
        } catch(e) {}
        try {
            const data = getClashPairings(detectCurrentSport());
            if (data && Array.isArray(data.pairs)) {
                for (const p of data.pairs) list.push(p);
            }
        } catch(e) {}
        for (const p of list) {
            if (!p) continue;
            const pTeam = clashNormName(p.rival);
            const pUser = clashNormName(p.rivalUser);
            if (u && pUser === u && pTeam) return String(p.rival || '').trim();
            if (t && pTeam === t && pUser) return String(p.rivalUser || '').trim();
        }
        return '';
    }

    // Nome a mostrar na janela "Desafio", a partir do botão clicado.
    // Segue a vista escolhida na tabela: em "Nomes das equipas" o nome da
    // equipa, em "Usernames" o username do rival. O MZ esconde um dos dois <a>
    // na linha, por isso decide primeiro o que está à vista; se os dois (ou
    // nenhum) estiverem à vista, decide o switch #name_toggle.
    function clashRivalFromButton(btn) {
        if (!btn || !btn.closest) return '';
        let row = null;
        try {
            row = btn.closest('.challenges-list--challenge') || btn.closest('tr');
        } catch(e) { row = null; }
        if (!row || !row.querySelectorAll) return '';
        const names = clashRowRivalNames(row);
        if (!names.team && !names.user) return '';
        let view = '';
        if (names.userVisible && !names.teamVisible) view = 'user';
        else if (names.teamVisible && !names.userVisible) view = 'team';
        if (!view) view = clashNameToggleView();
        if (view === 'user') return names.user || clashNameFromKnownPairs(names.team, '') || names.team;
        if (view === 'team') return names.team || clashNameFromKnownPairs('', names.user) || names.user;
        return names.team || names.user;
    }

    // Visível = tem caixa no layout (a janela fechada fica com display:none).
    function clashHintIsVisible(el) {
        if (!el) return false;
        try {
            if (el.getClientRects && el.getClientRects().length === 0) return false;
            const cs = window.getComputedStyle ? window.getComputedStyle(el) : null;
            if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return false;
        } catch(e) {}
        return true;
    }

    // Onde a linha "Rival:" entra. O ManagerZone não usa sempre o mesmo
    // wrapper: a janela do desafio normal vem em .mz_powerboxContent, mas a do
    // desafio adicional (membros principais) pode vir sem ele, o que deixava a
    // janela sem nome nenhum. Por isso tentamos, por ordem:
    //   1) #tacticSet dentro de .mz_powerboxContent (formato antigo);
    //   2) qualquer #tacticSet visível;
    //   3) o texto da pergunta (PT/EN/ES) — insere por cima dele.
    // Devolve { parent, before } ou null.
    function findClashHintAnchor() {
        const tacticAnchor = (sel) => {
            let table = null;
            try { table = sel.closest('table'); } catch(e) { table = null; }
            if (table && table.parentNode) return { parent: table.parentNode, before: table };
            // Sem tabela: entra dentro da própria caixa da janela, no topo, para
            // não ficar pendurada fora da modal.
            const holder = sel.parentNode;
            if (!holder) return null;
            return { parent: holder, before: holder.firstChild };
        };
        let boxes;
        try { boxes = document.querySelectorAll('.mz_powerboxContent'); } catch(e) { boxes = []; }
        for (let i = 0; i < boxes.length; i++) {
            let sel = null;
            try { sel = boxes[i].querySelector('#tacticSet'); } catch(e) { sel = null; }
            if (!sel || !clashHintIsVisible(sel)) continue;
            const anchor = tacticAnchor(sel);
            if (anchor) return anchor;
        }
        let sels;
        try { sels = document.querySelectorAll('#tacticSet'); } catch(e) { sels = []; }
        for (let i = 0; i < sels.length; i++) {
            if (!clashHintIsVisible(sels[i])) continue;
            const anchor = tacticAnchor(sels[i]);
            if (anchor) return anchor;
        }
        // Último recurso: o texto da pergunta da janela. Fica com o elemento
        // mais pequeno que o contém (o mais próximo da pergunta).
        const questionRe = /(escolhe a tua t[áa]ctica|choose your tactic|elige tu t[áa]ctica)/i;
        let cands;
        try { cands = document.querySelectorAll('div,td,th,p,span,label,b,strong,h1,h2,h3,h4'); } catch(e) { cands = []; }
        let best = null;
        let bestLen = Infinity;
        for (let i = 0; i < cands.length; i++) {
            const el = cands[i];
            if (!el.parentNode) continue;
            const txt = String(el.textContent || '');
            if (!txt || txt.length > 220 || txt.length >= bestLen) continue;
            if (!questionRe.test(txt) || !clashHintIsVisible(el)) continue;
            best = el;
            bestLen = txt.length;
        }
        if (best) return { parent: best.parentNode, before: best };
        return null;
    }

    // Pares do matcher guardados (por desporto).
    // A validade segue o calendário da jornada, não um prazo curto: uma jornada
    // pode durar 3-4 dias e o desafio pode ser feito no último dia. Por isso
    // guardamos o fim da jornada (deadline do Clash) e os pares valem até lá
    // +6h. Sem deadline (não detectado), usa-se 7 dias como rede de segurança.
    const CLASH_PAIRS_KEY = 'zoe_clash_pairs_';
    const CLASH_PAIRS_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
    const CLASH_PAIRS_DEADLINE_GRACE_MS = 6 * 60 * 60 * 1000;
    const CLASH_PAIRS_MIN_VALIDITY_MS = 12 * 60 * 60 * 1000;

    async function saveClashPairings(sport, ourId, rivalId, round, pairs) {
        if (!pairs || pairs.length === 0) return null;
        const sp = sport || detectCurrentSport();
        const now = Date.now();
        // Guardar JÁ, com a validade de segurança. O fim da jornada vem de outro
        // pedido (pode demorar 15s) e não pode reter os pares: enquanto isso a
        // janela "Desafio" já estava aberta e ficava sem cor.
        const data = {
            ourId: ourId || null,
            rivalId: rivalId || null,
            round: round == null ? null : round,
            ts: now,
            deadline: null,
            expiresAt: now + CLASH_PAIRS_MAX_AGE_MS,
            pairs: pairs
        };
        try { GM_setValue(CLASH_PAIRS_KEY + sp, JSON.stringify(data)); } catch(e) {}
        // Diagnóstico: se o utilizador da sessão não estiver nos pares, a cor
        // nunca vai aparecer — ficar com isso no log poupa muita adivinhação.
        let mine = 'sem utilizador detectado';
        try {
            const me = clashNormName(detectCurrentUser());
            if (me) mine = pairs.some(function(p) { return clashNormName(p.user) === me; }) ? 'sim' : 'não';
        } catch(e) {}
        console.log('ZOE Clash: pares do matcher guardados —', pairs.length, 'par(es)' +
            (round ? ' | jornada ' + round : '') +
            ' | utilizador nos pares: ' + mine +
            ' | válidos até ' + new Date(data.expiresAt).toLocaleString() +
            ' (7 dias, deadline a confirmar)');
        // Refina a validade com o fim da jornada (deadline do Clash). Os pares
        // ficam válidos até lá +6h, com mínimo de 12h.
        try {
            const deadline = await fetchClashDeadlineEnd(sp);
            // Só aceita um deadline plausível para a jornada em curso (até 10 dias).
            const deadlineOk = Number.isFinite(deadline) && deadline > (now - 86400000) &&
                deadline <= (now + 10 * 86400000);
            if (deadlineOk) {
                data.deadline = deadline;
                data.expiresAt = Math.max(deadline + CLASH_PAIRS_DEADLINE_GRACE_MS, Date.now() + CLASH_PAIRS_MIN_VALIDITY_MS);
                try { GM_setValue(CLASH_PAIRS_KEY + sp, JSON.stringify(data)); } catch(e) {}
                console.log('ZOE Clash: pares válidos até ao fim da jornada +6h —', new Date(data.expiresAt).toLocaleString());
            }
        } catch(e) {}
        return data;
    }

    function getClashPairings(sport) {
        try {
            const raw = GM_getValue(CLASH_PAIRS_KEY + (sport || detectCurrentSport()), '');
            if (!raw) return null;
            const data = (typeof raw === 'string') ? JSON.parse(raw) : raw;
            if (!data || !Array.isArray(data.pairs) || data.pairs.length === 0) return null;
            const expiresAt = Number(data.expiresAt) || 0;
            if (expiresAt > 0) {
                if (Date.now() > expiresAt) return null;
            } else if (Date.now() - (data.ts || 0) > CLASH_PAIRS_MAX_AGE_MS) {
                return null;
            }
            return data;
        } catch(e) { return null; }
    }

    function clashNormName(name) {
        let s = String(name == null ? '' : name);
        // Caracteres invisíveis (largura zero/BOM) aparecem colados nos nomes
        // das equipas e estragavam a comparação com a tabela do matcher.
        s = s.replace(/[\u200b-\u200d\ufeff]/g, '');
        // "Toruń" pode vir composto (n + acento) ou pré-composto: NFC iguala.
        try { s = s.normalize('NFC'); } catch(e) {}
        return s.replace(/\s+/g, ' ').trim().toLowerCase();
    }

    // As duas federações do clash a partir da própria página: o
    // #federation-select tem "Nossos desafios" (o nosso fid) e "Desafios
    // adversários" (o do rival), sem precisar de pedidos ao MZ.
    // ID da nossa federação apenas pela página. O #federation-select pode ter
    // uma única opção (ou não existir no layout móvel), e nesse caso a leitura
    // da aba Sync ficava sem fedId — o Sheets não encontrava a linha e o
    // telemóvel não destacava nada.
    function ourFedIdFromPage() {
        try {
            const vals = Array.from(document.querySelectorAll('#federation-select option'))
                .map(function(o) { return String(o.value || '').trim(); })
                .filter(function(v) { return /^\d+$/.test(v); });
            if (vals.length === 1) return vals[0];
            if (vals.length > 1) {
                const s = String(getOurFedId() || '').trim();
                return (s && vals.indexOf(s) >= 0) ? s : vals[0];
            }
        } catch(e) {}
        try {
            const links = Array.from(document.querySelectorAll('a[href*="p=federations"][href*="fid="]'));
            const ids = links.map(function(a) { return (a.href.match(/fid=(\d+)/) || [])[1]; }).filter(Boolean);
            const s = String(getOurFedId() || '').trim();
            if (s && ids.indexOf(s) >= 0) return s;
        } catch(e) {}
        return '';
    }

    function clashFedIdsFromPage() {
        let opts = [];
        try { opts = Array.from(document.querySelectorAll('#federation-select option')); } catch(e) { opts = []; }
        const values = opts.map(function(o) { return String(o.value || '').trim(); })
            .filter(function(v) { return /^\d+$/.test(v); });
        if (values.length < 2) return null;
        let ours = '';
        try { ours = String(getOurFedId() || '').trim(); } catch(e) { ours = ''; }
        const ourId = (ours && values.indexOf(ours) >= 0) ? ours : values[0];
        const rivalId = values.find(function(v) { return v !== ourId; }) || null;
        if (!ourId || !rivalId) return null;
        return { ourId: ourId, rivalId: rivalId };
    }

    // Garante os pares do matcher na página do clash: se não houver dados
    // válidos para esta jornada, pede a tabela ao statsxente e guarda-a. Assim
    // a cor aparece mesmo quando o fluxo completo da imagem ainda não correu.
    async function ensureClashPairings(sport) {
        const sp = sport || detectCurrentSport();
        const pageRound = clashPageRound();
        const existing = getClashPairings(sp);
        if (existing) {
            const exRound = (existing.round === null || existing.round === undefined) ? '' : String(existing.round).trim();
            const pageRoundStr = String(pageRound || '').trim();
            // Pares de outra jornada (ou sem jornada, quando a página já diz
            // qual é) não servem: renovar em vez de pintar o rival antigo.
            if (!pageRoundStr || (exRound && exRound === pageRoundStr)) return true;
            console.log('ZOE Clash: pares guardados são de outra jornada (' + (exRound || 'sem jornada') +
                ' vs página ' + pageRoundStr + ') — a renovar');
        }
        // Pedido já em curso: devolve-se a quem chamou (o clique) para poder
        // pintar a janela assim que chegar, em vez de desistir porque o pedido
        // feito no arranque da página ainda está a correr.
        if (window.__zoeClashPairsFetching) return window.__zoeClashPairsPromise || false;
        const ids = clashFedIdsFromPage();
        if (!ids) {
            console.log('ZOE Clash: sem as duas federações na página — pares do matcher não pedidos');
            return false;
        }
        window.__zoeClashPairsFetching = true;
        window.__zoeClashPairsPromise = (async function() {
            try {
                const cfg = getClashSettings(sp);
                const now = Date.now();
                const ago = now - (30 * 24 * 60 * 60 * 1000);
                // teams_offered tem de ser > 0 para o statsxente gerar os pares;
                // 16 cobre as federações normais sem limitar a proposta.
                const teams = Math.max(16, parseInt(cfg && cfg.teamsOffered, 10) || 1);
                const url = 'https://statsxente.com/MZ1/Functions/loadClashMatcher.php?fid=' + ids.ourId +
                    '&fid1=' + ids.rivalId + '&idioma=PORTUGUES&divisa=EUR&sport=' + encodeURIComponent(sp) +
                    '&type=offer&start_date=' + ago + '&final_date=' + now + '&limit=3&teams_offered=' + teams;
                const res = await fetchStatsxenteTable(url, 'pares do matcher (página)');
                const pairs = extractClashPairs(res && res.html);
                if (pairs.length === 0) {
                    console.log('ZOE Clash: matcher sem pares ao abrir a página — a cor fica sem dados');
                    return false;
                }
                await saveClashPairings(sp, ids.ourId, ids.rivalId, pageRound || null, pairs);
                return true;
            } catch(e) {
                console.warn('ZOE Clash: erro a obter pares do matcher:', e && e.message ? e.message : e);
                return false;
            }
        })();
        try {
            return await window.__zoeClashPairsPromise;
        } finally {
            window.__zoeClashPairsFetching = false;
            window.__zoeClashPairsPromise = null;
        }
    }

    // Adversário que o matcher atribuiu à nossa equipa nesta jornada.
    // A aba Sync manda sobre os pares do matcher: é lá que o dispositivo que
    // gerou (e publicou) a tabela escreveu o rival desta jornada. Os pares do
    // statsxente são uma previsão que é recalculada a cada pedido — um
    // dispositivo que só os descarregue noutro dia recebe outro emparelhamento
    // (foi assim que o telemóvel destacou luckyvic88 quando a tabela desta
    // jornada tinha decabc). Só sem par na aba Sync se usa o matcher.
    function clashAssignedPair() {
        const sp = detectCurrentSport();
        const syncPair = getSyncClashPair(sp);
        if (syncPair) return syncPair;
        const data = getClashPairings(sp);
        if (data) {
            // Pares guardados noutra jornada não podem pintar o rival desta
            // página: o matcher é recalculado e o adversário muda de jornada
            // para jornada. Sem jornada nos pares (dados antigos) e com a
            // página a dizer qual é, também não se arrisca.
            const pageRound = String(clashPageRound() || '').trim();
            const dataRound = (data.round === null || data.round === undefined) ? '' : String(data.round).trim();
            if (pageRound && (!dataRound || dataRound !== pageRound)) {
                console.log('ZOE Clash: pares do matcher são da jornada ' + (dataRound || '?') +
                    ' (página: ' + pageRound + ') — não usados no destaque');
                return null;
            }
            const me = clashNormName(detectCurrentUser());
            if (me) {
                const found = data.pairs.find(p => clashNormName(p.user) === me);
                if (found) return found;
            }
        }
        return null;
    }

    function clashAssignedRivalName() {
        const pair = clashAssignedPair();
        return pair ? String(pair.rival || '').trim() : '';
    }

    // O nome clicado pode ser o da equipa (normal) ou o do utilizador (quando
    // o toggle "Usernames" do Clash está ligado): aceitamos os dois.
    function clashPairMatchesName(pair, name) {
        const n = clashNormName(name);
        if (!pair || !n) return false;
        return clashNormName(pair.rival) === n || clashNormName(pair.rivalUser) === n;
    }

    // Cor e explicação do nome na janela: verde quando é o adversário que o
    // matcher nos atribuiu nesta jornada, vermelho quando não é. Sem pares
    // guardados fica sem cor, em vez de arriscar dizer o contrário.
    // Verde no futebol, azul no hóquei: as duas modalidades usam o mesmo cartão
    // e a cor distingue-as de relance. O vermelho é igual nas duas.
    function clashRivalOkColor(sport) {
        return (sport || detectCurrentSport()) === 'hockey' ? '#2196f3' : '#4caf50';
    }

    // Fundo do nome (só do nome, não da célula/coluna): o mesmo verde/azul, com
    // transparência para o texto continuar legível em tema claro e escuro.
    function clashRivalOkBackground(sport) {
        return (sport || detectCurrentSport()) === 'hockey'
            ? 'rgba(33, 150, 243, 0.22)'
            : 'rgba(76, 175, 80, 0.22)';
    }

    function clashRivalVerdict(name) {
        const pair = clashAssignedPair();
        const assigned = pair ? String(pair.rival || '').trim() : '';
        const sport = detectCurrentSport();
        if (!assigned) {
            return { color: 'inherit', background: '', title: 'Sem pares do matcher guardados para esta jornada' };
        }
        if (clashPairMatchesName(pair, name)) {
            return {
                color: clashRivalOkColor(sport),
                background: clashRivalOkBackground(sport),
                title: 'É o teu adversário desta jornada (matcher)'
            };
        }
        return {
            color: '#f44336',
            background: '',
            title: 'Não é o teu adversário atribuído (matcher: ' + assigned + ')'
        };
    }

    // Destaca o rival atribuído na própria tabela do Clash (#clash_table), não
    // só na janela "Desafio": assim o nome aparece colorido mal a página abre,
    // sem ser preciso clicar em nada. Só o nome (o <a>), nunca a linha/coluna.
    function clashPageRivalAnchors() {
        let list = [];
        try { list = Array.from(document.querySelectorAll('#clash_table a.team-name')); } catch(e) { list = []; }
        if (list.length === 0) {
            try { list = Array.from(document.querySelectorAll('.challenges-list--challenge a.team-name')); } catch(e) { list = []; }
        }
        return list;
    }

    function clashClearPageRivalStyle(a) {
        if (!a || !a.style) return;
        // Só limpa o que este script pintou; o resto da página fica intocado.
        if (!a.dataset || a.dataset.zoeRival !== '1') return;
        a.style.color = '';
        a.style.background = '';
        a.style.padding = '';
        a.style.borderRadius = '';
        a.style.boxShadow = '';
        a.style.whiteSpace = '';
        // O display nunca é tocado (nem ao pintar nem ao limpar). O MZ usa o
        // display inline para alternar "Usernames"/"Nomes das equipas";
        // repor aqui o valor antigo desfazia o display:none que ele acabou de
        // aplicar e voltava a mostrar o nome da equipa ao lado do username.
        a.removeAttribute('data-zoe-prev-display');
        a.removeAttribute('title');
        try { a.dataset.zoeRival = '0'; } catch(e) {}
    }

    // Pinta o nome do rival (equipa ou username) sem mexer no display: era o
    // display:inline-block forçado que mostrava "username NomeDaEquipa" quando
    // a vista passava a "Usernames".
    function clashPaintRivalElement(el, sport) {
        if (!el || !el.style) return false;
        if (el.dataset && el.dataset.zoeRival === '1') return true;
        const bg = clashRivalOkBackground(sport);
        el.style.color = clashRivalOkColor(sport);
        el.style.background = bg;
        // O realce é feito com box-shadow em vez de padding: num elemento
        // inline o padding deslocava o nome para a direita e aumentava a altura
        // da linha (ficava desalinhado das outras linhas da tabela). O
        // box-shadow pinta à volta sem mexer no layout nem no display.
        el.style.borderRadius = '6px';
        el.style.boxShadow = '0 0 0 4px ' + bg;
        // Nomes compridos (ex.: "☆冰谷☆★云飞扬★☆Flying Clouds☆") partiam na
        // última palavra porque o elemento é inline. nowrap fecha o texto numa
        // só linha sem mexer no display (que pertence ao MZ).
        el.style.whiteSpace = 'nowrap';
        el.title = 'É o teu adversário desta jornada (matcher)';
        try { el.dataset.zoeRival = '1'; } catch(e) {}
        return true;
    }

    function clashTableRows() {
        let rows = [];
        try { rows = Array.from(document.querySelectorAll('#clash_table tbody tr')); } catch(e) { rows = []; }
        if (rows.length === 0) {
            try { rows = Array.from(document.querySelectorAll('.challenges-list--challenge')); } catch(e) { rows = []; }
        }
        return rows;
    }

    // Célula do nome (<td> com .challenges-list--challenge): o destaque fica
    // limitado ao nome, nunca à linha/coluna dos resultados.
    function clashRowNameScope(row) {
        if (!row || !row.querySelector) return row;
        let scope = null;
        try { scope = row.querySelector('.challenges-list--challenge'); } catch(e) { scope = null; }
        return scope || row;
    }

    // A linha é a do rival? Compara todos os nomes da célula: o nome da equipa
    // pode estar escondido (modo "Usernames") e o visível ser o username.
    function clashRowMatchesPair(scope, pair) {
        if (!scope || !pair || !scope.querySelectorAll) return false;
        let els = [];
        try { els = Array.from(scope.querySelectorAll('a, span, strong, b')); } catch(e) { els = []; }
        for (const el of els) {
            if (el.childElementCount) continue;
            if (clashPairMatchesName(pair, el.textContent)) return true;
        }
        return false;
    }

    // Pinta só o que está à vista. No modo "Usernames" o <a class="team-name">
    // tem display:none: fica escondido e pinta-se o username. Sem username no
    // DOM não se pinta nada (nunca se força o nome da equipa a aparecer).
    function clashPaintRivalNamesInScope(scope, pair, sport) {
        if (!scope || !pair || !scope.querySelectorAll) return 0;
        let painted = 0;
        let els = [];
        try { els = Array.from(scope.querySelectorAll('a, span, strong, b')); } catch(e) { els = []; }
        for (const el of els) {
            if (el.childElementCount) continue;
            if (el.classList && el.classList.contains('challenges--link')) continue;
            if (!clashPairMatchesName(pair, el.textContent)) continue;
            if (!clashHintIsVisible(el)) continue;
            if (clashPaintRivalElement(el, sport)) painted++;
        }
        return painted;
    }

    // Jornada que a página do Clash mostra ("Jornada 4 | Época 100.2 | ...").
    function clashPageRound() {
        try {
            const el = document.querySelector('.top-pane__season');
            const m = (el ? el.textContent : '').match(/jornada\s*(\d+)/i);
            if (m) return m[1];
        } catch(e) {}
        return '';
    }

    function clashPageSeason() {
        try {
            const el = document.querySelector('.top-pane__season');
            const m = (el ? el.textContent : '').match(/época\s*([\d.]+)/i);
            if (m) return m[1];
        } catch(e) {}
        return '';
    }

    // Rival do nosso manager guardado por jornada (aba Sync, colunas I/J/K). Ao
    // contrário de SYNC_RIVAL_KEY (uma entrada por desporto, reescrita a cada
    // leitura), este guarda a jornada certa até ela acabar: o aviso do próprio
    // continua a mostrar a federação adversária e o adversário da jornada mesmo
    // que a página do Clash ainda esteja na anterior.
    const ROUND_RIVAL_KEY = 'zoe_rival_round_';
    const ROUND_RIVAL_TTL_MS = 8 * 24 * 60 * 60 * 1000;

    function saveRoundRival(sport, round, season, rivalU, rivalE, rivalFed) {
        if (round === undefined || round === null || round === '') return;
        const u = String(rivalU || '').trim();
        const e = String(rivalE || '').trim();
        const f = String(rivalFed || '').trim();
        if (!u && !e && !f) return;
        const key = ROUND_RIVAL_KEY + (sport || detectCurrentSport());
        let all = {};
        try { all = JSON.parse(GM_getValue(key, '{}')) || {}; } catch(err) { all = {}; }
        all[String(season || '') + '|' + String(round)] = {
            round: String(round),
            season: String(season || ''),
            rivalU: u,
            rivalE: e,
            rivalFed: f,
            ts: Date.now()
        };
        // Só as 4 jornadas mais recentes: as anteriores já não interessam.
        const ids = Object.keys(all).sort((a, b) => (all[b].ts || 0) - (all[a].ts || 0));
        for (const id of ids.slice(4)) delete all[id];
        try { GM_setValue(key, JSON.stringify(all)); } catch(err) {}
    }

    function getRoundRival(sport, round, season) {
        if (round === undefined || round === null || round === '') return null;
        let all = {};
        try { all = JSON.parse(GM_getValue(ROUND_RIVAL_KEY + (sport || detectCurrentSport()), '{}')) || {}; } catch(err) { return null; }
        for (const id of Object.keys(all)) {
            const d = all[id];
            if (!d || !d.ts || (Date.now() - d.ts) > ROUND_RIVAL_TTL_MS) continue;
            if (String(d.round) !== String(round)) continue;
            if (season && d.season && String(d.season) !== String(season)) continue;
            if (!d.rivalE && !d.rivalU && !d.rivalFed) continue;
            return d;
        }
        return null;
    }

    // Uma espera pelo Clash da jornada só entra no log uma vez por meia hora.
    // Devolve true quando é esta tentativa que fica registada.
    function shouldLogRoundWait(sport, round, season, minMs) {
        const key = 'zoe_roundwait_log_' + (sport || detectCurrentSport());
        const janela = (minMs === undefined) ? (30 * 60 * 1000) : Number(minMs);
        try {
            const prev = JSON.parse(GM_getValue(key, 'null'));
            if (prev && String(prev.round) === String(round) &&
                String(prev.season || '') === String(season || '') &&
                (Date.now() - Number(prev.ts || 0)) < janela) {
                return false;
            }
        } catch(e) {}
        try { GM_setValue(key, JSON.stringify({ round: String(round), season: String(season || ''), ts: Date.now() })); } catch(e) {}
        return true;
    }

    // Cache local do rival da jornada (aba Sync) por desporto. Só é usada
    // quando federação/jornada/época coincidem; caso contrário volta-se a ler
    // a aba Sync.
    function getCachedSyncRival(sport, round, fedId, season) {
        try {
            const raw = GM_getValue(SYNC_RIVAL_KEY + (sport || detectCurrentSport()), '');
            if (!raw) return null;
            const d = (typeof raw === 'string') ? JSON.parse(raw) : raw;
            if (!d || !d.ts) return null;
            if (Date.now() - d.ts > SYNC_RIVAL_TTL_MS) return null;
            if (round && d.round && String(d.round).trim() !== String(round).trim()) return null;
            if (season && d.season && String(d.season).trim() !== String(season).trim()) return null;
            if (fedId && d.fedId && String(d.fedId).trim() !== String(fedId).trim()) return null;
            if (!String(d.rivalU || '').trim() && !String(d.rivalE || '').trim()) return null;
            return d;
        } catch(e) { return null; }
    }

    function saveCachedSyncRival(sport, data) {
        try {
            const d = data || {};
            GM_setValue(SYNC_RIVAL_KEY + (sport || detectCurrentSport()), JSON.stringify({
                fedId: String(d.fedId || ''),
                sport: String(d.sport || sport || ''),
                round: String(d.round || ''),
                season: String(d.season || ''),
                rivalU: String(d.rivalU || ''),
                rivalE: String(d.rivalE || ''),
                ts: Date.now()
            }));
        } catch(e) {}
    }

    // Guarda o par em memória para o resto da página (destaque, janela e cor).
    function useSyncClashPair(sp, dados) {
        const rivalU = String((dados && dados.rivalU) || '').trim();
        const rivalE = String((dados && dados.rivalE) || '').trim();
        if (!rivalU && !rivalE) return false;
        // Sem nome de sessão (telemóvel sem cabeçalho) o par vale na mesma: o
        // destaque só compara o rival/rivalUser.
        const me = detectCurrentUser() || '';
        window.__zoeSyncClashPair = {
            sport: sp,
            pair: { user: me, team: '', rival: rivalE || rivalU, rivalUser: rivalU }
        };
        return true;
    }

    // Rival desta jornada segundo a aba Sync (username + equipa). Serve os
    // dispositivos que nunca geraram a tabela e por isso não têm pares do
    // matcher guardados — sem isto a página do Clash abria sem destaque.
    async function ensureSyncClashPair(sport) {
        const sp = sport || detectCurrentSport();
        const ids = clashFedIdsFromPage();
        if (ids && ids.ourId) {
            // A leitura da aba Sync procura pela nossa federação; numa instalação
            // nova o ID ainda pode não estar guardado.
            try { if (!getOurFedId()) saveOurFedId(ids.ourId); } catch(e) {}
        }
        const pageRound = clashPageRound();
        const pageSeason = clashPageSeason();
        const fedId = (ids && ids.ourId) ? ids.ourId : (getOurFedId() || '');

        // 1) Cache do browser (federação + desporto + jornada + época): não há
        // pedido ao Sheets. É o caminho normal depois da primeira leitura.
        const cached = getCachedSyncRival(sp, pageRound, fedId, pageSeason);
        if (cached) {
            const okCache = useSyncClashPair(sp, cached);
            const rival = cached.rivalE || cached.rivalU || '?';
            console.log('ZOE Clash: rival em cache (jornada ' + (cached.round || '?') + ') = ' + rival + ' — sem ler a aba Sync');
            return okCache;
        }

        // 2) Sem cache para esta jornada (ou a jornada mudou): ler a aba Sync.
        const st = await fetchSyncState(sp, true);
        if (!st) return false;
        const syncRound = String(st.round || '').trim();
        if (pageRound && syncRound && pageRound !== syncRound) {
            console.log('ZOE Clash: aba Sync tem a jornada ' + syncRound + ' (página: ' + pageRound + ') — sem destaque automático');
            return false;
        }
        const rivalU = String(st.rivalU || '').trim();
        const rivalE = String(st.rivalE || st.rival || '').trim();
        if (!rivalU && !rivalE) return false;
        const dados = {
            fedId: fedId || st.fedId || '',
            sport: sp,
            round: pageRound || syncRound,
            season: pageSeason,
            rivalU: rivalU,
            rivalE: rivalE
        };
        saveCachedSyncRival(sp, dados);
        const ok = useSyncClashPair(sp, dados);
        console.log('ZOE Clash: rival da aba Sync = ' + (rivalU || '?') + (rivalE && rivalE !== rivalU ? ' (' + rivalE + ')' : '') + ' — guardado em cache para esta jornada');
        return ok;
    }

    function getSyncClashPair(sport) {
        const data = window.__zoeSyncClashPair;
        if (!data || !data.pair) return null;
        if (String(data.sport || '') !== String(sport || detectCurrentSport())) return null;
        return data.pair;
    }

    function applyClashPageRivalHighlight() {
        if (window.location.search.indexOf('sub=clash') < 0) return 0;
        const sport = detectCurrentSport();
        const pair = clashAssignedPair();
        // Limpar o que ficou pintado na execução anterior (a tabela é
        // redesenhada ao trocar de federação ou de vista).
        try {
            for (const el of Array.from(document.querySelectorAll('[data-zoe-rival="1"]'))) {
                clashClearPageRivalStyle(el);
            }
        } catch(e) {}
        let painted = 0;
        if (pair) {
            for (const row of clashTableRows()) {
                const scope = clashRowNameScope(row);
                if (!clashRowMatchesPair(scope, pair)) continue;
                painted += clashPaintRivalNamesInScope(scope, pair, sport);
            }
        }
        // 🕵️ ao lado do nome do rival: abre o último jogo dele noutra janela,
        // para se ver a táctica. Só entra quando o URL já é conhecido; até lá
        // pede-se em segundo plano (e a pintura volta quando ele chegar).
        try {
            const spyUrl = pair ? clashRivalSpyUrl(sport, pair) : '';
            syncClashRivalSpyLink(spyUrl);
            if (pair && !spyUrl) requestRivalLastMatch(sport);
        } catch(e) {}
        const fonte = getSyncClashPair(sport) ? 'aba Sync' : 'pares do matcher';
        if (painted) {
            console.log('ZOE Clash: rival "' + (pair.rival || pair.rivalUser || '?') + '" destacado na tabela do Clash (' + painted + ' linha(s), fonte: ' + fonte + ')');
        }
        // A aba Sync tem o rival que o dispositivo que gerou a tabela escreveu
        // para esta jornada. Sem ela em memória lê-se sempre — mesmo que o
        // matcher já tenha pintado alguém — para corrigir um emparelhamento
        // diferente assim que a resposta chega.
        if (!getSyncClashPair(sport)) requestSyncClashPair(sport);
        return painted;
    }

    // Leitura da aba Sync em segundo plano. Antes era uma tentativa única por
    // carregamento: se falhasse (rede móvel, Apps Script a acordar) ou chegasse
    // antes de a página ter o ID da federação, ficava-se sem destaque até
    // recarregar. Agora tenta até 3 vezes, com espera crescente.
    function requestSyncClashPair(sport) {
        const st = window.__zoeSyncPairReq || (window.__zoeSyncPairReq = { running: false, attempts: 0, round: null });
        const round = clashPageRound();
        if (st.round !== round) { st.round = round; st.attempts = 0; }
        if (st.running || st.attempts >= 3) return;
        st.running = true;
        st.attempts += 1;
        const attempt = st.attempts;
        const retry = function() {
            if (attempt < 3) setTimeout(function() { requestSyncClashPair(sport); }, attempt * 4000);
        };
        Promise.resolve()
            .then(function() { return ensureSyncClashPair(sport); })
            .then(function(ok) {
                st.running = false;
                if (ok) {
                    st.attempts = 0;
                    try { applyClashPageRivalHighlight(); } catch(e) {}
                    return;
                }
                retry();
            })
            .catch(function(e) {
                st.running = false;
                console.warn('ZOE Clash: leitura da aba Sync para o destaque falhou:', e && e.message ? e.message : e);
                retry();
            });
    }

    // --- Último jogo do rival (ver a táctica dele) ---
    // Caminho: página da federação rival (?p=federations&fid=XXXX) → link
    // "Último confronto" (?p=federations&sub=clash&cid=NNNN) → linha desse
    // confronto em que o nome do nosso rival vem DEPOIS do " - ":
    // "equipa_x - ☆Nosso Rival☆" vale, "☆Nosso Rival☆ - equipa_x" não → URL
    // do jogo. É esse URL que o emoji 🕵️ abre numa janela nova.
    // Validade igual à do destaque do rival: o URL "cola" até ao fim da
    // jornada (deadline do Clash + 6h) e só é renovado quando a jornada acaba
    // ou quando o rival muda (a cache é validada por federação + equipa +
    // jornada + época). Sem deadline detectado, 7 dias como rede de segurança.
    const RIVAL_MATCH_KEY = 'zoe_rival_match_';
    const RIVAL_MATCH_GRACE_MS = 6 * 60 * 60 * 1000;
    const RIVAL_MATCH_MIN_VALIDITY_MS = 12 * 60 * 60 * 1000;
    const RIVAL_MATCH_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
    // URL do "Último confronto" da federação rival (o cid) desta jornada. O
    // caminho tem duas páginas grandes (~180 KB cada): a da federação rival só
    // serve para descobrir este link. Guardá-lo evita voltar a descarregá-la
    // quando o jogo tem de ser procurado outra vez na mesma jornada (rival
    // mudou, cache do jogo limpa, etc.) — no telemóvel é o passo mais pesado.
    const RIVAL_CLASH_KEY = 'zoe_rival_clash_';

    function getCachedRivalClash(sport, rivalId, round, season) {
        try {
            const raw = GM_getValue(RIVAL_CLASH_KEY + (sport || detectCurrentSport()), '');
            if (!raw) return null;
            const d = (typeof raw === 'string') ? JSON.parse(raw) : raw;
            if (!d || !d.clashUrl) return null;
            if (rivalId && d.rivalId && String(d.rivalId) !== String(rivalId)) return null;
            if (round && d.round && String(d.round).trim() !== String(round).trim()) return null;
            if (season && d.season && String(d.season).trim() !== String(season).trim()) return null;
            const expiresAt = Number(d.expiresAt) || 0;
            if (expiresAt > 0) {
                if (Date.now() > expiresAt) return null;
            } else if (Date.now() - (d.ts || 0) > RIVAL_MATCH_MAX_AGE_MS) {
                return null;
            }
            return d;
        } catch(e) { return null; }
    }

    function saveCachedRivalClash(sport, dados) {
        try {
            const d = dados || {};
            if (!d.clashUrl) return;
            GM_setValue(RIVAL_CLASH_KEY + (sport || detectCurrentSport()), JSON.stringify({
                rivalId: String(d.rivalId || ''),
                round: String(d.round || ''),
                season: String(d.season || ''),
                clashUrl: String(d.clashUrl || ''),
                expiresAt: Number(d.expiresAt) || 0,
                ts: Date.now()
            }));
        } catch(e) {}
    }

    function zoeAbsoluteUrl(href) {
        const h = String(href || '').trim();
        if (!h) return '';
        try { return new URL(h, window.location.href).href; } catch(e) { return h; }
    }

    // Texto sem acentos e em minúsculas (o MZ pode servir a página noutro idioma).
    function zoePlainText(v) {
        return String(v == null ? '' : v).normalize('NFD').replace(/[\u0300-\u036f]/g, '')
            .toLowerCase().replace(/\s+/g, ' ').trim();
    }

    // URL do "Último confronto" na página da federação rival.
    function extractLastClashUrl(html) {
        if (!html) return '';
        let doc = null;
        try { doc = new DOMParser().parseFromString(html, 'text/html'); } catch(e) { return ''; }
        const alvos = ['ultimo confronto', 'last clash', 'ultimo enfrentamiento'];
        let links = [];
        try { links = Array.from(doc.querySelectorAll('a[href]')); } catch(e) { links = []; }
        const link = links.find(function(a) {
            const href = String(a.getAttribute('href') || '');
            if (!/sub=clash/i.test(href) || !/cid=\d+/i.test(href)) return false;
            const titulo = zoePlainText(a.getAttribute('title'));
            const texto = zoePlainText(a.textContent);
            return alvos.indexOf(titulo) >= 0 || alvos.indexOf(texto) >= 0;
        }) || links.find(function(a) {
            const href = String(a.getAttribute('href') || '');
            return /sub=clash/i.test(href) && /cid=\d+/i.test(href);
        }) || null;
        return link ? zoeAbsoluteUrl(link.getAttribute('href')) : '';
    }

    // O nosso rival é o SEGUNDO nome do link do jogo?
    // Estrutura do Clash: <a class="challenge-link__name"> com
    // <span class="text-ellipsis">Equipa A</span> - <span class="text-ellipsis">Equipa B</span>.
    // Só vale quando o nome calha em B (depois do " - ").
    function clashNameIsSecondIn(nameLink, row, teamName) {
        const alvo = clashNormName(teamName);
        if (!alvo) return false;
        let spans = [];
        try { spans = nameLink ? Array.from(nameLink.querySelectorAll('.text-ellipsis')) : []; } catch(e) { spans = []; }
        if (spans.length >= 2) return clashNormName(spans[1].textContent) === alvo;
        const fonte = nameLink || row;
        const txt = String(fonte && fonte.textContent || '').replace(/\s+/g, ' ').trim();
        if (txt.indexOf(' - ') < 0) return false;
        const partes = txt.split(' - ');
        return clashNormName(partes[partes.length - 1]) === alvo;
    }

    // URL do jogo (dentro do último confronto) em que o nosso rival é o segundo
    // nome. A lista vem do jogo mais recente para o mais antigo: fica o primeiro
    // que cumpre a regra; se o rival só aparecer como primeiro nome, não há URL.
    function extractRivalMatchUrl(html, teamName) {
        const alvo = clashNormName(teamName);
        if (!html || !alvo) return '';
        let doc = null;
        try { doc = new DOMParser().parseFromString(html, 'text/html'); } catch(e) { return ''; }
        let rows = [];
        try { rows = Array.from(doc.querySelectorAll('tr')); } catch(e) { rows = []; }
        for (const row of rows) {
            let nameLink = null;
            try { nameLink = row.querySelector('a.challenge-link__name'); } catch(e) { nameLink = null; }
            if (!clashNameIsSecondIn(nameLink, row, teamName)) continue;
            let href = nameLink ? String(nameLink.getAttribute('href') || '') : '';
            if (!href) {
                let matchLink = null;
                try { matchLink = row.querySelector('a[href*="p=match"][href*="mid="]'); } catch(e) { matchLink = null; }
                href = matchLink ? String(matchLink.getAttribute('href') || '') : '';
            }
            if (href) return zoeAbsoluteUrl(href);
        }
        return '';
    }

    function getCachedRivalMatch(sport, rivalId, team, round, season) {
        try {
            const raw = GM_getValue(RIVAL_MATCH_KEY + (sport || detectCurrentSport()), '');
            if (!raw) return null;
            const d = (typeof raw === 'string') ? JSON.parse(raw) : raw;
            if (!d || !d.url) return null;
            if (clashNormName(d.team) !== clashNormName(team)) return null;
            if (round && d.round && String(d.round).trim() !== String(round).trim()) return null;
            if (season && d.season && String(d.season).trim() !== String(season).trim()) return null;
            if (rivalId && d.rivalId && String(d.rivalId).trim() !== String(rivalId).trim()) return null;
            const expiresAt = Number(d.expiresAt) || 0;
            if (expiresAt > 0) {
                // Passou o fim da jornada (+6h): o URL é renovado.
                if (Date.now() > expiresAt) return null;
            } else if (Date.now() - (d.ts || 0) > RIVAL_MATCH_MAX_AGE_MS) {
                return null;
            }
            return d;
        } catch(e) { return null; }
    }

    function saveCachedRivalMatch(sport, dados) {
        try {
            const d = dados || {};
            GM_setValue(RIVAL_MATCH_KEY + (sport || detectCurrentSport()), JSON.stringify({
                rivalId: String(d.rivalId || ''),
                sport: String(d.sport || sport || ''),
                team: String(d.team || ''),
                round: String(d.round || ''),
                season: String(d.season || ''),
                clashUrl: String(d.clashUrl || ''),
                url: String(d.url || ''),
                deadline: Number(d.deadline) || 0,
                expiresAt: Number(d.expiresAt) || 0,
                ts: Date.now()
            }));
        } catch(e) {}
    }

    // Refina a validade com o fim da jornada (deadline do Clash), como se faz
    // com os pares do matcher: até lá +6h, com mínimo de 12h. Corre depois de o
    // URL já estar guardado — o 🕵️ não pode esperar por este pedido.
    async function refineRivalMatchExpiry(sp, team, round, season) {
        try {
            const deadline = await fetchClashDeadlineEnd(sp);
            const now = Date.now();
            const deadlineOk = Number.isFinite(deadline) && deadline > (now - 86400000) &&
                deadline <= (now + 10 * 86400000);
            if (!deadlineOk) return;
            const cached = getCachedRivalMatch(sp, '', team, round, season);
            if (!cached) return;
            const expiresAt = Math.max(deadline + RIVAL_MATCH_GRACE_MS, now + RIVAL_MATCH_MIN_VALIDITY_MS);
            if (cached.clashUrl) {
                saveCachedRivalClash(sp, {
                    rivalId: cached.rivalId, round: cached.round, season: cached.season,
                    clashUrl: cached.clashUrl, expiresAt: expiresAt
                });
            }
            saveCachedRivalMatch(sp, {
                rivalId: cached.rivalId,
                team: cached.team,
                round: cached.round,
                season: cached.season,
                clashUrl: cached.clashUrl,
                url: cached.url,
                deadline: deadline,
                expiresAt: expiresAt
            });
            console.log('ZOE Clash: último jogo do rival válido até ao fim da jornada +6h — ' + new Date(expiresAt).toLocaleString());
        } catch(e) {}
    }

    // ID da federação rival (a que estamos a defrontar nesta jornada).
    function clashRivalFedId() {
        let ids = null;
        try { ids = clashFedIdsFromPage(); } catch(e) { ids = null; }
        if (ids && ids.rivalId) return String(ids.rivalId);
        // Layout móvel sem o select: os emblemas das duas federações têm fid=.
        try {
            const ours = String(getOurFedId() || '').trim();
            if (!ours) return '';
            const fids = Array.from(document.querySelectorAll('a[href*="p=federations"][href*="fid="]'))
                .map(function(a) { return (String(a.getAttribute('href') || '').match(/fid=(\d+)/) || [])[1]; })
                .filter(Boolean);
            const outro = fids.find(function(f) { return f !== ours; });
            if (outro) return String(outro);
        } catch(e) {}
        return '';
    }

    async function zoeFetchHtmlSameOrigin(url) {
        const resp = await fetch(url, { credentials: 'same-origin', headers: { 'Accept': 'text/html' } });
        if (!resp || !resp.ok) throw new Error('HTTP ' + (resp ? resp.status : '?'));
        return resp.text();
    }

    // Calendário (sub=league&tab=schedule): mapa jornada -> URL do confronto
    // (cid) em que a federação rival participa. A página lista, por jornada
    // ("Jornada N - data"), uma tabela com uma linha por confronto, e cada linha
    // liga ao confronto dessa jornada (feds de um lado e do outro).
    function extractScheduleClashUrls(html, rivalId) {
        const mapa = {};
        const texto = String(html || '');
        const fid = String(rivalId || '').trim().replace(/[^0-9]/g, '');
        if (!texto || !fid) return mapa;
        const reCab = /Jornada\s+(\d+)\s*-\s*\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}/gi;
        const cabecalhos = [];
        let m;
        while ((m = reCab.exec(texto))) cabecalhos.push({ round: parseInt(m[1], 10), index: m.index });
        if (!cabecalhos.length) return mapa;
        const reFid = new RegExp('fid=' + fid + '(?![0-9])');
        for (let i = 0; i < cabecalhos.length; i++) {
            const ini = cabecalhos[i].index;
            const fim = (i + 1 < cabecalhos.length) ? cabecalhos[i + 1].index : texto.length;
            const linhas = texto.slice(ini, fim).match(/<tr[\s\S]*?<\/tr>/gi) || [];
            for (let j = 0; j < linhas.length; j++) {
                if (!reFid.test(linhas[j])) continue;
                const cid = (linhas[j].match(/[?&](?:amp;)?cid=(\d+)/i) || [])[1];
                if (!cid) continue;
                if (!mapa[cabecalhos[i].round]) {
                    mapa[cabecalhos[i].round] = 'https://www.managerzone.com/?p=federations&sub=clash&cid=' + cid;
                }
                break;
            }
        }
        return mapa;
    }

    // Fallback do 🕵️: se o "Último confronto" da federação rival não tem o jogo
    // do rival, procura no calendário as jornadas anteriores (jornada atual −1,
    // −2, ... até à jornada 1) e tenta lá. A jornada já visitada não se repete e
    // na jornada 1 não há jogos anteriores — o 🕵️ fica então sem link.
    async function findRivalMatchInEarlierClashes(sport, team, rivalId, round, jaVisitado) {
        const sp = sport || detectCurrentSport();
        const r = parseInt(round, 10) || 0;
        if (!r || r <= 1) {
            console.log('ZOE Clash: jornada ' + (r || '?') + ' — não há jornadas anteriores para procurar o jogo do rival');
            return null;
        }
        let schedUrl = 'https://www.managerzone.com/?p=federations&sub=league&tab=schedule';
        if (sp && sp !== 'soccer') schedUrl += '&share_sport=' + encodeURIComponent(sp);
        const html = await zoeFetchHtmlSameOrigin(schedUrl);
        const mapa = extractScheduleClashUrls(html, rivalId);
        const vistos = {};
        if (jaVisitado) vistos[String(jaVisitado)] = true;
        for (let j = r - 1; j >= 1; j--) {
            const cu = mapa[j];
            if (!cu) continue;
            if (vistos[cu]) {
                console.log('ZOE Clash: jornada ' + j + ' já visitada (' + cu + ')');
                continue;
            }
            vistos[cu] = true;
            let ch = '';
            try {
                ch = await zoeFetchHtmlSameOrigin(cu);
            } catch(e) {
                console.warn('ZOE Clash: jornada ' + j + ' não abriu (' + cu + ')');
                continue;
            }
            const url = extractRivalMatchUrl(ch, team);
            if (url) {
                console.log('ZOE Clash: "último confronto" sem o rival — jogo encontrado na jornada ' + j + ' (' + cu + ')');
                return { url: url, clashUrl: cu, round: j };
            }
            console.log('ZOE Clash: "' + team + '" não jogou na jornada ' + j + ' (' + cu + ')');
        }
        return null;
    }

    // Resolve o URL do último jogo do rival (e guarda em cache por jornada).
    async function resolveRivalLastMatchUrl(sport) {
        const sp = sport || detectCurrentSport();
        const pair = clashAssignedPair();
        const team = String(pair && pair.rival || '').trim();
        const rivalId = clashRivalFedId();
        if (!team) return '';
        if (!rivalId) {
            console.log('ZOE Clash: sem ID da federação rival na página — último jogo do rival não pedido');
            return '';
        }
        const round = clashPageRound();
        const season = clashPageSeason();
        const cached = getCachedRivalMatch(sp, rivalId, team, round, season);
        if (cached) return cached.url;
        // O link "Último confronto" já é conhecido nesta jornada? Salta a
        // página da federação rival (uma das duas descargas grandes).
        const cachedClash = getCachedRivalClash(sp, rivalId, round, season);
        const t0 = Date.now();
        let fedMs = 0;
        let clashMs = 0;
        let clashUrl = cachedClash ? cachedClash.clashUrl : '';
        if (clashUrl) {
            console.log('ZOE Clash: "último confronto" da federação ' + rivalId + ' em cache — salta a página da federação');
        } else {
            const fedUrl = 'https://www.managerzone.com/?p=federations&fid=' + encodeURIComponent(rivalId);
            const fedHtml = await zoeFetchHtmlSameOrigin(fedUrl);
            fedMs = Date.now() - t0;
            clashUrl = extractLastClashUrl(fedHtml);
        }
        let url = '';
        if (clashUrl) {
            const t1 = Date.now();
            const clashHtml = await zoeFetchHtmlSameOrigin(clashUrl);
            clashMs = Date.now() - t1;
            url = extractRivalMatchUrl(clashHtml, team);
            if (!url) {
                console.log('ZOE Clash: "' + team + '" não aparece como segundo nome no último confronto (' + clashUrl + ')');
            }
        } else {
            console.log('ZOE Clash: federação ' + rivalId + ' sem link "Último confronto"');
        }
        // Fallback: calendário da federação rival -> jornadas anteriores.
        if (!url) {
            try {
                const achado = await findRivalMatchInEarlierClashes(sp, team, rivalId, round, clashUrl);
                if (achado && achado.url) {
                    url = achado.url;
                    clashUrl = achado.clashUrl;
                }
            } catch(e) {
                console.warn('ZOE Clash: calendário da federação rival indisponível:', e && e.message ? e.message : e);
            }
        }
        if (!url) {
            console.log('ZOE Clash: sem jogo do rival para mostrar no 🕵️ (nem no último confronto nem em jornadas anteriores)');
            return '';
        }
        const now = Date.now();
        saveCachedRivalMatch(sp, {
            rivalId: rivalId,
            sport: sp,
            team: team,
            round: round,
            season: season,
            clashUrl: clashUrl,
            url: url,
            expiresAt: now + RIVAL_MATCH_MAX_AGE_MS
        });
        saveCachedRivalClash(sp, {
            rivalId: rivalId,
            round: round,
            season: season,
            clashUrl: clashUrl,
            expiresAt: now + RIVAL_MATCH_MAX_AGE_MS
        });
        // Fica já válido (rede de segurança) e afina-se até ao fim da jornada.
        void refineRivalMatchExpiry(sp, team, round, season);
        console.log('ZOE Clash: último jogo do rival = ' + url + ' (confronto ' + clashUrl + ') em ' +
            (Date.now() - t0) + 'ms (federação ' + fedMs + 'ms, confronto ' + clashMs + 'ms' +
            (cachedClash ? ', link em cache' : '') + ') — guardado até ao fim da jornada');
        return url;
    }

    // URL já conhecido (cache ou pedido desta página). '' enquanto não houver.
    function clashRivalSpyUrl(sport, pair) {
        const sp = sport || detectCurrentSport();
        const team = String(pair && pair.rival || '').trim();
        if (!team) return '';
        const round = clashPageRound();
        const season = clashPageSeason();
        const cached = getCachedRivalMatch(sp, clashRivalFedId(), team, round, season);
        if (cached) return cached.url;
        const st = window.__zoeRivalMatchReq;
        const key = String(season) + '|' + String(round) + '|' + clashNormName(team);
        if (st && st.key === key && st.url) return st.url;
        return '';
    }

    // Pedido em segundo plano, no máximo 2 tentativas por jornada+rival.
    function requestRivalLastMatch(sport) {
        const st = window.__zoeRivalMatchReq || (window.__zoeRivalMatchReq = { running: false, key: '', attempts: 0, url: '' });
        const pair = clashAssignedPair();
        const team = String(pair && pair.rival || '').trim();
        if (!team) return;
        const key = String(clashPageSeason()) + '|' + String(clashPageRound()) + '|' + clashNormName(team);
        if (st.key !== key) { st.key = key; st.attempts = 0; st.url = ''; }
        if (st.running || st.attempts >= 2) return;
        st.running = true;
        st.attempts += 1;
        Promise.resolve()
            .then(function() { return resolveRivalLastMatchUrl(sport); })
            .then(function(url) {
                st.running = false;
                if (!url) return;
                st.url = url;
                st.attempts = 2;
                try { applyClashPageRivalHighlight(); } catch(e) {}
            })
            .catch(function(e) {
                st.running = false;
                console.warn('ZOE Clash: não foi possível obter o último jogo do rival:', e && e.message ? e.message : e);
            });
    }

    function clashRivalPaintedEl() {
        try {
            const els = Array.from(document.querySelectorAll('#clash_table [data-zoe-rival="1"]'));
            if (!els.length) return null;
            // A página pode ter mais do que uma tabela (desktop/mobile): o 🕵️
            // vai para o nome que está à vista, não para a cópia escondida.
            for (const el of els) {
                try { if (clashHintIsVisible(el)) return el; } catch(e) {}
            }
            return els[0];
        } catch(e) { return null; }
    }

    // Põe (ou tira) o 🕵️ logo a seguir ao nome destacado do rival. Só mexe no
    // DOM quando é preciso: o observador da tabela volta a pintar a cada
    // mutação, por isso um insert repetido ficaria num ciclo.
    function syncClashRivalSpyLink(url) {
        const alvo = url ? clashRivalPaintedEl() : null;
        let icon = window.__zoeClashSpyIcon || null;
        if (!icon) {
            try { icon = document.querySelector('a.zoe-rival-spy'); } catch(e) { icon = null; }
        }
        // Um re-render da tabela (acontece no telemóvel) pode clonar a linha com
        // o 🕵️ lá dentro: o nó que está em memória deixa de estar na página e a
        // cópia fica no DOM. Sem isto o script inseria o nó antigo ao lado da
        // cópia e apareciam dois emojis ("…Flying Clouds☆🕵️🕵️"). Fica sempre
        // um só: prefere-se a cópia que está na página e apagam-se as restantes.
        const ligadoNaPagina = (el) => {
            try { return !!(el && (document.contains(el) || el.isConnected === true)); } catch(e) { return false; }
        };
        try {
            const todos = Array.from(document.querySelectorAll('a.zoe-rival-spy'));
            if (!ligadoNaPagina(icon)) {
                const vivo = todos.filter(ligadoNaPagina)[0];
                if (vivo) icon = vivo;
            }
            for (const t of todos) {
                if (t === icon) continue;
                if (t.parentNode) t.parentNode.removeChild(t);
            }
        } catch(e) {}
        if (!alvo) {
            if (icon && icon.parentNode) icon.parentNode.removeChild(icon);
            window.__zoeClashSpyIcon = null;
            if (window.__zoeSpyParent && window.__zoeSpyParent.style) {
                window.__zoeSpyParent.style.whiteSpace = '';
                window.__zoeSpyParent.style.minWidth = '';
            }
            window.__zoeSpyParent = null;
            // Devolve ao nome o tamanho e os limites originais (pode ter sido
            // reduzido/limitado para o 🕵️ caber na linha).
            if (window.__zoeSpyNameEl && window.__zoeSpyNameEl.style) {
                window.__zoeSpyNameEl.style.fontSize = '';
                window.__zoeSpyNameEl.style.maxWidth = '';
                window.__zoeSpyNameEl.style.overflow = '';
                window.__zoeSpyNameEl.style.textOverflow = '';
                window.__zoeSpyNameEl.style.letterSpacing = '';
            }
            window.__zoeSpyNameEl = null;
            return false;
        }
        if (!icon) {
            icon = document.createElement('a');
            icon.className = 'zoe-rival-spy';
            icon.textContent = '🕵️';
            icon.target = '_blank';
            icon.rel = 'noopener noreferrer';
            // font-size 1em: o emoji não aumenta a altura da linha (o botão
            // "Desafio" ficava uns pixels mais baixo que os das outras linhas).
            icon.style.cssText = 'margin-left:4px;text-decoration:none;cursor:pointer;font-size:1em;line-height:1;vertical-align:middle;white-space:nowrap';
            icon.title = 'Ver a táctica do rival no último confronto (abre noutra janela)';
        }
        if (String(icon.getAttribute('href') || '') !== url) icon.setAttribute('href', url);
        window.__zoeClashSpyIcon = icon;
        // O nome é inline-block e com nowrap: ocupa a célula e o 🕵️ caía para
        // a linha de baixo. Com nowrap no contentor, nome e emoji ficam na
        // mesma linha ("☆冰谷☆ … ☆🕵️"). Repõe-se quando o ícone sai.
        try {
            const pai = alvo.parentNode;
            if (pai && pai.style) {
                if (window.__zoeSpyParent && window.__zoeSpyParent !== pai && window.__zoeSpyParent.style) {
                    window.__zoeSpyParent.style.whiteSpace = '';
                    window.__zoeSpyParent.style.minWidth = '';
                }
                pai.style.whiteSpace = 'nowrap';
                // Sem isto o item flex não encolhe (min-width:auto) e o nome
                // comprido empurra o contentor do botão "Desafio".
                pai.style.minWidth = '0';
                window.__zoeSpyParent = pai;
            }
        } catch(e) {}
        if (alvo.nextSibling !== icon) {
            try { alvo.parentNode.insertBefore(icon, alvo.nextSibling); } catch(e) {}
        }
        // A linha do desafio é um flex com nowrap e o contentor do nome não tem
        // min-width:0: nome + 🕵️ podem exceder a célula e empurrar o
        // flex-grow-0 do botão "Desafio" (ficava desalinhado dos outros). Se a
        // linha transbordar, reduz-se a letra do nome (como na janela
        // "Desafio") até tudo caber — o botão não sai do sítio.
        try { clashFitRivalSpyLine(alvo, icon); } catch(e) {}
        return true;
    }

    // O contentor do nome é flex-grow-1 sem min-width:0: o nome + 🕵️ alargavam
    // o item e empurravam o botão "Desafio" (desalinhado dos outros). Com
    // min-width:0 o botão volta ao sítio, mas o nome comprido passa a
    // transbordar por baixo dele e esconde o 🕵️. Aqui o nome fica limitado à
    // largura que sobra — o ícone aparece sempre entre o nome e o botão.
    function clashFitRivalSpyLine(nameEl, icon) {
        if (!nameEl) return;
        window.__zoeSpyNameEl = nameEl;
        try {
            nameEl.style.fontSize = '';
            nameEl.style.maxWidth = '';
            nameEl.style.overflow = '';
            nameEl.style.textOverflow = '';
            nameEl.style.letterSpacing = '';
        } catch(e) { return; }
        const container = nameEl.parentNode;
        if (!container || !container.clientWidth) return;
        // O 🕵️ fica um pouco mais pequeno e mais colado ao nome: no telemóvel
        // cada pixel que ele poupa vai para a letra do nome.
        if (icon && icon.style) {
            try {
                icon.style.fontSize = '0.9em';
                icon.style.marginLeft = '2px';
            } catch(e) {}
        }
        const medir = function() {
            // Espaço ocupado pelo que está ao lado do nome (🕵️, ícone do adversário, espaços).
            let outros = 0;
            for (let i = 0; i < container.childNodes.length; i++) {
                const no = container.childNodes[i];
                if (no === nameEl) continue;
                if (no.nodeType === 1) {
                    let w = 0;
                    try { w = no.getBoundingClientRect().width || no.offsetWidth || 0; } catch(e) { w = 0; }
                    outros += w + 2;
                } else if (no.nodeType === 3 && no.textContent) {
                    outros += 2;
                }
            }
            let largura = 0;
            try { largura = nameEl.getBoundingClientRect().width || 0; } catch(e) { largura = 0; }
            return { espaco: Math.floor(container.clientWidth - outros - 1), largura: largura };
        };
        let m = medir();
        if (m.espaco < 40) return;
        // 1) Primeiro mantém-se a letra no tamanho da tabela e aperta-se só o
        // espaço entre caracteres (décimos de pixel por letra; num nome
        // comprido chega para o 🕵️ caber sem o texto ficar pequeno).
        const apertos = ['-0.1px', '-0.2px', '-0.3px'];
        for (const ls of apertos) {
            if (m.largura <= m.espaco) break;
            nameEl.style.letterSpacing = ls;
            m = medir();
        }
        // O tamanho da letra do nome destacado nunca é reduzido (pedido do
        // utilizador): se o nome não couber ao lado do ícone, corta-se com
        // "…" — mantém sempre o mesmo tamanho das outras equipas.
        if (m.largura > m.espaco) {
            // 2) rede de segurança: corta com "…" para nunca ficar debaixo do botão.
            nameEl.style.maxWidth = m.espaco + 'px';
            nameEl.style.overflow = 'hidden';
            nameEl.style.textOverflow = 'ellipsis';
        }
    }

    // A tabela é redesenhada ao trocar "Nossos desafios"/"Desafios
    // adversários" (AJAX): volta-se a pintar, com 400 ms de folga.
    function installClashPageRivalWatch() {
        if (window.__zoeClashPageRivalWatch) return;
        const paint = function() { try { applyClashPageRivalHighlight(); } catch(e) {} };
        // Throttle (não debounce): durante um redesenho do MZ há mutações
        // seguidas e um debounce ficava sempre a reiniciar o temporizador.
        let timer = null;
        const schedule = function() {
            if (timer) return;
            timer = setTimeout(function() { timer = null; paint(); }, 120);
        };
        // O MZ substitui o <table id="clash_table"> inteiro ao alternar
        // "Usernames"/"Nomes das equipas". Observar o próprio #clash_table
        // deixava de ver as alterações quando esse nó era trocado (o observer
        // ficava preso a um nó fora da página) — daí o destaque demorar ou não
        // voltar. O body é estável.
        try {
            const obs = new MutationObserver(schedule);
            obs.observe(document.body, { childList: true, subtree: true });
            window.__zoeClashPageRivalWatch = obs;
        } catch(e) {}
        // O redesenho vem por AJAX: repintar em vários instantes depois do
        // clique faz o destaque aparecer mal a tabela nova entra.
        const burst = function() {
            [0, 120, 350, 700, 1200, 2000].forEach(function(ms) {
                setTimeout(function() { paint(); }, ms);
            });
        };
        const isToggle = function(el) {
            try {
                if (!el || !el.closest) return false;
                return !!(el.closest('#name_toggle') || el.closest('.name-toggle') || el.closest('#federation-select'));
            } catch(e) { return false; }
        };
        document.addEventListener('click', function(e) { if (isToggle(e && e.target)) burst(); }, true);
        document.addEventListener('change', function(e) { if (isToggle(e && e.target)) burst(); }, true);
        paint();
    }

    // Diagnóstico numa linha no log: o que o script sabe nesta página. Também
    // disponível na consola como ZoeClashDebug.debug().
    function logClashRivalDebug(sport) {
        const sp = sport || detectCurrentSport();
        let ids = null;
        try { ids = clashFedIdsFromPage(); } catch(e) { ids = null; }
        let me = '';
        try { me = detectCurrentUser(); } catch(e) { me = ''; }
        const data = getClashPairings(sp);
        const pair = clashAssignedPair();
        console.log('ZOE Clash DEBUG | sport=' + sp +
            ' | ids da página=' + (ids ? ids.ourId + '/' + ids.rivalId : 'não encontrados') +
            ' | utilizador=' + (me || '?') +
            ' | pares=' + (data ? data.pairs.length + ', válidos até ' + new Date(data.expiresAt).toLocaleString() : 'NENHUM guardado') +
            ' | estou nos pares=' + (pair ? 'sim' : 'não') +
            ' | rival atribuído=' + (pair ? pair.rival : '—'));
        return { sport: sp, ids: ids, user: me, pairs: data ? data.pairs : [], pair: pair };
    }

    function applyClashRivalHint() {
        const name = clashRivalHintName();
        if (!name) return false;
        // A linha da janela anterior pode continuar no DOM (escondida): essas
        // são descartadas e fica só uma visível, senão ficávamos a colorir uma
        // janela fechada e a deixar linhas órfãs.
        let line = null;
        try {
            const existing = document.querySelectorAll('#zoe-clash-rival-line');
            for (const el of Array.from(existing)) {
                if (!line && document.contains(el) && clashHintIsVisible(el)) {
                    line = el;
                } else if (el.parentNode) {
                    el.parentNode.removeChild(el);
                }
            }
        } catch(e) { line = null; }
        if (!line) {
            const anchor = findClashHintAnchor();
            if (!anchor) return false;
            line = document.createElement('div');
            line.id = 'zoe-clash-rival-line';
            line.appendChild(document.createElement('strong'));
            anchor.parent.insertBefore(line, anchor.before || null);
        }
        // Layout: etiqueta "Rival:" encostada à esquerda e o nome centrado na
        // modal. O padding é simétrico (56px dos dois lados) para o nome ficar
        // no meio da linha e nunca passar por cima da etiqueta.
        if (!line.dataset || line.dataset.zoeRivalLeft !== '1') {
            line.style.cssText = 'position:relative;margin:8px auto 10px;width:90%;box-sizing:border-box;text-align:center;font-size:12px;padding:6px 56px;border-radius:4px;color:inherit;background:rgba(128,128,128,0.16);border:1px solid rgba(128,128,128,0.55)';
            try { line.dataset.zoeRivalLeft = '1'; } catch(e) {}
        }
        // Etiqueta à esquerda (cor do tema, sem cor de veredicto).
        let labelEl = null;
        try { labelEl = line.querySelector('.zoe-clash-rival-label'); } catch(e) { labelEl = null; }
        if (!labelEl) {
            // Limpa etiquetas antigas em nó de texto, se existirem.
            for (const node of Array.from(line.childNodes)) {
                if (node.nodeType === 3 && /Rival:/.test(node.nodeValue || '')) line.removeChild(node);
            }
            labelEl = document.createElement('span');
            labelEl.className = 'zoe-clash-rival-label';
            labelEl.textContent = 'Rival:';
            labelEl.style.cssText = 'position:absolute;left:10px;top:50%;transform:translateY(-50%);white-space:nowrap;opacity:0.85';
            line.insertBefore(labelEl, line.firstChild);
        }
        const strongEl = line.querySelector('strong');
        if (!strongEl) return true;
        const nameChanged = strongEl.textContent !== name;
        if (nameChanged) strongEl.textContent = name;
        const verdict = clashRivalVerdict(name);
        strongEl.style.color = verdict.color;
        // Fundo aplicado apenas ao <strong> (o nome) — nunca à célula, à linha
        // da tabela do clash ou à coluna.
        if (verdict.background) {
            strongEl.style.background = verdict.background;
            strongEl.style.padding = '1px 8px';
            strongEl.style.borderRadius = '10px';
            strongEl.style.display = 'inline-block';
        } else {
            strongEl.style.background = '';
            strongEl.style.padding = '';
            strongEl.style.borderRadius = '';
            strongEl.style.display = '';
        }
        // O nome tem de ficar numa só linha: nomes compridos (ex.:
        // "☆冰谷☆★云飞扬★☆Flying Clouds☆") partiam na modal. Fica nowrap e,
        // se ainda não couber entre a etiqueta e a margem, reduz-se meio ponto
        // de cada vez em vez de deixar cair a última palavra para baixo.
        strongEl.style.whiteSpace = 'nowrap';
        strongEl.style.display = 'inline-block';
        try {
            const avail = (line.clientWidth || 0) - 96;
            if (avail > 60) {
                strongEl.style.fontSize = '';
                let fs = 12;
                while (fs > 8.5 && strongEl.getBoundingClientRect().width > avail) {
                    fs -= 0.5;
                    strongEl.style.fontSize = fs + 'px';
                }
            }
        } catch(e) {}
        line.title = verdict.title;
        if (nameChanged) {
            console.log('ZOE Clash: rival "' + name + '" na janela — ' +
                (verdict.color === 'inherit' ? 'sem dados do matcher (sem cor)' : verdict.title));
        }
        return true;
    }

    function stopClashRivalHintWatch() {
        if (window.__zoeClashRivalHintObserver) {
            try { window.__zoeClashRivalHintObserver.disconnect(); } catch(e) {}
            window.__zoeClashRivalHintObserver = null;
        }
        if (window.__zoeClashRivalHintTimer) {
            clearInterval(window.__zoeClashRivalHintTimer);
            window.__zoeClashRivalHintTimer = null;
        }
    }

    function watchClashRivalHint() {
        // Cada clique recomeça a observação. Antes, um relógio que ainda estivesse
        // no período de graça da janela anterior bloqueava o novo (o guard
        // "já há timer" fazia return), e quando a janela nova abria já não havia
        // ninguém a olhar — daí o nome aparecer só às vezes.
        stopClashRivalHintWatch();
        const startedAt = Date.now();
        let appliedAt = 0;
        // A janela é construída por JS depois do clique (às vezes só depois de
        // um pedido AJAX). Tentamos já e repetimos, e além do intervalo também
        // olhamos para cada mudança do DOM — assim uma janela montada mais
        // tarde não escapa. Depois de injetar, continuamos alguns segundos
        // porque a janela pode ser redesenhada ao abrir.
        let lastRun = 0;
        const tryApply = () => {
            // O MutationObserver dispara muitas vezes; 100 ms de folga chega.
            const now = Date.now();
            if (now - lastRun < 100) return;
            lastRun = now;
            if (applyClashRivalHint() && !appliedAt) appliedAt = Date.now();
            const done = appliedAt ? (Date.now() - appliedAt >= CLASH_RIVAL_HINT_GRACE_MS)
                                   : (Date.now() - startedAt >= CLASH_RIVAL_HINT_MAX_MS);
            if (!done) return;
            if (!appliedAt) {
                // Diagnóstico: diz o que existe para se perceber porque falhou.
                let nTactic = 0;
                let nBox = 0;
                try { nTactic = document.querySelectorAll('#tacticSet').length; } catch(e) {}
                try { nBox = document.querySelectorAll('.mz_powerboxContent').length; } catch(e) {}
                console.warn('ZOE Clash: janela de desafio não reconhecida — o nome não foi injectado (#tacticSet=' + nTactic +
                    ', .mz_powerboxContent=' + nBox + ')');
            }
            stopClashRivalHintWatch();
        };
        window.__zoeClashRivalHintTimer = setInterval(tryApply, CLASH_RIVAL_HINT_POLL_MS);
        try {
            const observer = new MutationObserver(tryApply);
            observer.observe(document.body, { childList: true, subtree: true });
            window.__zoeClashRivalHintObserver = observer;
        } catch(e) {}
        tryApply();
    }

    function installClashRivalHint() {
        if (window.__zoeClashRivalHintInstalled) return;
        window.__zoeClashRivalHintInstalled = true;
        // Fase de captura: corre antes do handler do ManagerZone (que abre a
        // janela) e não depende de o clique chegar ao document.
        document.addEventListener('click', function(e) {
            let btn = null;
            try {
                btn = (e && e.target && e.target.closest) ? e.target.closest('.challenge_button') : null;
            } catch(err) { btn = null; }
            if (!btn) return;
            const name = clashRivalFromButton(btn);
            if (!name) return;
            window.__zoeClashRivalHint = { name: name, ts: Date.now() };
            // O clique deixava o botão com o anel de foco (linha preta à volta).
            // Tirar o foco depois do evento não afecta a janela do ManagerZone,
            // que abre com este mesmo clique.
            try {
                btn.style.outline = 'none';
                setTimeout(function() {
                    try { if (document.activeElement === btn) btn.blur(); } catch(err) {}
                }, 0);
            } catch(err) {}
            console.log('ZOE Clash: desafio para "' + name + '" — nome a mostrar na janela');
            // Sem pares guardados? Pedir agora: quando a resposta chegar, a
            // observação em curso volta a aplicar a cor.
            try {
                const sp = detectCurrentSport();
                if (!getClashPairings(sp)) {
                    // Quando os pares chegarem, pinta a janela já aberta e a tabela.
                    Promise.resolve(ensureClashPairings(sp)).then(function(ok) {
                        if (!ok) return;
                        applyClashRivalHint();
                        applyClashPageRivalHighlight();
                    }).catch(function() {});
                }
            } catch(err) {}
            watchClashRivalHint();
        }, true);
    }

    // --- Init ---

    function init() {
        if (window.self !== window.top) {
            console.log('ZOE: a correr dentro de um iframe, sem agendamento automático');
            return;
        }
        if (window.location.search.includes('p=federations') && !window.location.search.includes('fid=') && !window.location.search.includes('id=') && !window.location.search.includes('sub=')) {
            detectFedIdFromHash();
        }
        injectClashIcon();
        // Nome do rival na janela "Desafio" (só aparece quando o utilizador
        // clica num botão "Desafio"; fora disso o listener não faz nada).
        installClashRivalHint();
        const sport = detectCurrentSport();
        // Só um separador pode mostrar o aviso do próprio desafio: esta aba
        // registar-se e a que o utilizador está a ver (ou a última activa) é a
        // dona. Mudar de aba leva o aviso para a aba nova.
        try { installSelfWarnTabSync(sport); } catch(e) {}
        // Um "avisa-me daqui a X" guardado (refresh da página, separador reaberto)
        // volta a valer por si, sem esperar pelo Lembrete do Desafio.
        try { resumeSelfWarnLater(sport); } catch(e) {}
        // Um adiamento manual de 10 min guardado continua a valer depois de
        // navegar dentro do MZ (o temporizador da página anterior já não existe).
        try { startAutoMsgDeferWatch(sport); } catch(e) {}
        // Aviso do próprio que estava aberto quando a página foi recarregada (ou
        // quando se mudou de página): volta a aparecer já, sem esperar pelo LD.
        try { resumeSelfWarnPending(sport); } catch(e) {}
        // Na página do clash, se ainda não houver pares válidos do matcher para
        // esta jornada, pede-os em segundo plano (é aqui que se clica em
        // "Desafio", por isso a cor fica pronta antes do primeiro clique).
        if (window.location.search.indexOf('sub=clash') >= 0) {
            // Destaca o rival na tabela da própria página (não só na janela
            // "Desafio"): fica visível mal a página abre.
            try { applyClashPageRivalHighlight(); } catch(e) {}
            installClashPageRivalWatch();
            setTimeout(function() {
                Promise.resolve(ensureClashPairings(sport)).then(function() {
                    applyClashPageRivalHighlight();
                    logClashRivalDebug(sport);
                }).catch(function() {});
            }, 800);
            window.ZoeClashDebug = {
                debug: () => logClashRivalDebug(sport),
                pairs: () => getClashPairings(sport),
                fetch: () => ensureClashPairings(sport),
                page: () => applyClashPageRivalHighlight(),
                verdict: (nome) => clashRivalVerdict(nome),
                ids: () => clashFedIdsFromPage(),
                me: () => detectCurrentUser()
            };
        }
        // "Novidades nesta versão": uma única vez, na primeira execução depois
        // de instalar o script. Em atualizações não aparece.
        if (ZOE_SHOW_WHATS_NEW) setTimeout(showWhatsNewModal, 1200);

        // DEBUG (pode remover em produção): expõe helpers para testar o fallback na consola.
        // Ex.:  await ZoeDebug.resolveStandings('soccer')   -> {ourId, rivalId} ou null
        //       await ZoeDebug.fetchStandings('soccer', true) -> fids da página prev=1
        //       await ZoeDebug.fetchStandings('soccer', false) -> fids da página atual
        //       await ZoeDebug.fetchOurFedIdFromPage('hockey')   -> fid lido em ?p=federations (ou null)
        window.ZoeDebug = {
            resolveStandings: (s) => resolveOurFedIdViaStandings(s || sport),
            fetchStandings: (s, prev) => fetchStandingsFids(s || sport, prev),
            extract: (html) => extractStandingsFids(html),
            fetchOurFedIdFromPage: (s) => fetchOurFedIdFromFederationsPage(s || sport),
            extractOurFedIdFromHtml: (html) => extractOurFedIdFromFederationsHtml(html)
        };
        if (window.location.search.includes('zoe_selftest=1')) {
            console.log('ZOE DEBUG selftest: a testar fallback standings para sport=' + sport);
            (async () => {
                try {
                    const prev = await fetchStandingsFids(sport, true);
                    const cur = await fetchStandingsFids(sport, false);
                    console.log('ZOE DEBUG selftest: fids prev=1 =', prev);
                    console.log('ZOE DEBUG selftest: fids atual  =', cur);
                    const fb = await resolveOurFedIdViaStandings(sport);
                    console.log('ZOE DEBUG selftest: resultado =', JSON.stringify(fb));
                    if (fb && fb.ourId && fb.rivalId) console.log('ZOE DEBUG selftest: MATCH encontrado (ourId=' + fb.ourId + ', rivalId=' + fb.rivalId + ')');
                    else console.log('ZOE DEBUG selftest: SEM MATCH — o erro seria mantido');
                } catch (e) {
                    console.error('ZOE DEBUG selftest: erro =', e.message);
                }
            })();
        }

        // O Lembrete do Desafio é independente do AutoRun. Antes era chamado no
        // .then() do AutoRun: quando o AutoRun não terminava (à espera de rede,
        // por exemplo), o lembrete nunca chegava a ser agendado e não aparecia
        // nem a modal nem o indicador no canto. Agora arranca em paralelo; se o
        // fluxo do Clash estiver a correr, o próprio scheduleAutoMessage adia-se.
        setTimeout(() => {
            scheduleAutoRun(sport)
                .catch(function(e) { console.log('ZOE AutoRun: erro ao agendar:', e); });
            scheduleAutoMessage(sport)
                .catch(function(e) { console.log('ZOE AutoMsg: erro ao agendar:', e); });
        }, 500);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

})();
