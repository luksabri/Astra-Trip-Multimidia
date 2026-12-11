import React, { useState, useEffect, useRef } from 'react';
import {
  StyleSheet,
  Text,
  View,
  TouchableOpacity,
  SafeAreaView,
  StatusBar,
  ScrollView,
  Alert,
  Modal,
  TextInput,
  Platform,
  useWindowDimensions,
} from 'react-native';
import { UsbSerialManager, Parity } from 'react-native-usb-serialport-for-android';

let RNFS = null;
try {
  // Opcional: persiste o dispositivo USB escolhido entre reinicializações se react-native-fs estiver instalado
  // eslint-disable-next-line global-require
  RNFS = require('react-native-fs');
} catch (e) {
  RNFS = null;
}

const STATUSBAR_HEIGHT = Platform.OS === 'android' ? StatusBar.currentHeight || 24 : 0;
const CAPACIDADE_TANQUE_LITROS = 52;
const BAUD_RATE = 115200;
const SAVED_USB_FILE = RNFS?.DocumentDirectoryPath
  ? `${RNFS.DocumentDirectoryPath}/astra_saved_usb.json`
  : null;

const TRIP_VAZIA = { km: 0, litros: 0, media_kml: 0, tempo_min: 0 };
const TELEMETRIA_PADRAO = {
  instantaneo: { velocidade: 0, consumo: 0, unidade: 'km/L', cutoff: false },
  tanque: { porcentagem: 0, litros_restantes: 0, autonomia_km: 0 },
  trip_a: TRIP_VAZIA,
  trip_b: TRIP_VAZIA,
  trip_total: TRIP_VAZIA,
};

function stringParaHex(texto) {
  let hex = '';
  for (let i = 0; i < texto.length; i += 1) {
    hex += texto.charCodeAt(i).toString(16).padStart(2, '0');
  }
  return hex;
}

function decodificarPayloadSerial(raw) {
  if (raw === null || raw === undefined) return '';
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    return raw.map((byte) => String.fromCharCode(byte)).join('');
  }
  return String(raw);
}

function formatarPortaUsb(dev, idx) {
  const vendorNum = typeof dev.vendorId === 'number' ? dev.vendorId : null;
  const productNum = typeof dev.productId === 'number' ? dev.productId : null;
  const vendorHex = vendorNum !== null ? vendorNum.toString(16).toUpperCase().padStart(4, '0') : '';
  const productHex = productNum !== null ? productNum.toString(16).toUpperCase().padStart(4, '0') : '';
  const vidPid = vendorHex && productHex ? `${vendorHex}:${productHex}` : '';
  const baseName = dev.productName || dev.deviceName || `USB Device ${idx + 1}`;

  return {
    id: dev.deviceId,
    deviceId: dev.deviceId,
    vendorId: vendorNum,
    productId: productNum,
    vidPid,
    deviceName: dev.deviceName || '',
    name: vidPid ? `${baseName} (${vidPid})` : baseName,
  };
}

function mesmoUsbSalvo(porta, salvo) {
  if (!porta || !salvo) return false;
  if (porta.vidPid && salvo.vidPid && porta.vidPid === salvo.vidPid) return true;
  if (
    porta.vendorId !== null &&
    porta.productId !== null &&
    salvo.vendorId === porta.vendorId &&
    salvo.productId === porta.productId
  ) {
    return true;
  }
  if (porta.deviceName && salvo.deviceName && porta.deviceName === salvo.deviceName) {
    return true;
  }
  return porta.deviceId === salvo.deviceId;
}

export default function App() {
  const { width, height } = useWindowDimensions();
  const isLandscape = width > height;

  const [connected, setConnected] = useState(false);
  const [portName, setPortName] = useState('USB Serial');
  const [modalVisible, setModalVisible] = useState(false);
  const [availablePorts, setAvailablePorts] = useState([]);
  const [savedUsb, setSavedUsb] = useState(null);

  const [precoCombustivel, setPrecoCombustivel] = useState('5.80');
  const [activeTrip, setActiveTrip] = useState('A');
  const [totalModalVisible, setTotalModalVisible] = useState(false);
  const [telemetry, setTelemetry] = useState(TELEMETRIA_PADRAO);

  const rxBufferRef = useRef('');
  const activeConnectionRef = useRef(null);
  const savedUsbRef = useRef(null);

  useEffect(() => {
    savedUsbRef.current = savedUsb;
  }, [savedUsb]);

  useEffect(() => {
    carregarUsbSalvo();
    return () => {
      desconectar();
    };
  }, []);

  const carregarUsbSalvo = async () => {
    if (!RNFS || !SAVED_USB_FILE) return;
    try {
      const exists = await RNFS.exists(SAVED_USB_FILE);
      if (!exists) return;
      const content = await RNFS.readFile(SAVED_USB_FILE, 'utf8');
      const parsed = JSON.parse(content);
      if (parsed && typeof parsed === 'object') {
        setSavedUsb(parsed);
        savedUsbRef.current = parsed;
      }
    } catch (e) {
      // Ignora erro de leitura inicial
    }
  };

  const salvarUsbEscolhido = async (porta) => {
    const registro = {
      deviceId: porta.deviceId,
      vendorId: porta.vendorId,
      productId: porta.productId,
      vidPid: porta.vidPid,
      deviceName: porta.deviceName,
      name: porta.name,
      salvoEm: Date.now(),
    };
    setSavedUsb(registro);
    savedUsbRef.current = registro;

    if (RNFS && SAVED_USB_FILE) {
      try {
        await RNFS.writeFile(SAVED_USB_FILE, JSON.stringify(registro), 'utf8');
      } catch (e) {
        // Mantém salvo em memória caso a escrita em arquivo falhe
      }
    }
  };

  const listarUsbsConectados = async () => {
    const devices = await UsbSerialManager.list();
    const referenciaSalva = savedUsbRef.current;
    const ports = (devices || []).map((dev, idx) => {
      const formatada = formatarPortaUsb(dev, idx);
      return {
        ...formatada,
        isSaved: mesmoUsbSalvo(formatada, referenciaSalva),
      };
    });

    // Coloca o dispositivo salvo no topo sem remover os demais USBs conectados
    ports.sort((a, b) => (a.isSaved === b.isSaved ? 0 : a.isSaved ? -1 : 1));
    return ports;
  };

  const consumirChunkSerial = (chunk) => {
    const texto = decodificarPayloadSerial(chunk);
    if (!texto) return;

    rxBufferRef.current += texto;
    const linhas = rxBufferRef.current.split('\n');
    rxBufferRef.current = linhas.pop() ?? '';

    for (const linha of linhas) {
      const limpa = linha.trim();
      if (!limpa) continue;
      if (limpa.startsWith('[LOG]') || limpa.startsWith('Salvo:')) continue;

      const inicioJson = limpa.indexOf('{');
      const fimJson = limpa.lastIndexOf('}');
      if (inicioJson !== -1 && fimJson > inicioJson) {
        processarMensagemJSON(limpa.slice(inicioJson, fimJson + 1));
      }
    }
  };

  const abrirModalConexao = async () => {
    try {
      const ports = await listarUsbsConectados();
      setAvailablePorts(ports);

      if (ports.length === 0) {
        Alert.alert('Nenhum USB encontrado', 'Verifique se o cabo USB/ESP32 está conectado.');
        return;
      }

      setModalVisible(true);
    } catch (err) {
      Alert.alert('Erro', err?.message || 'Não foi possível listar dispositivos USB.');
    }
  };

  const conectarDispositivo = async (porta, options = {}) => {
    const { persistSelection = true, silentError = false } = options;

    try {
      await desconectar();
      rxBufferRef.current = '';

      if (persistSelection) {
        await salvarUsbEscolhido(porta);
      }

      const granted = await UsbSerialManager.tryRequestPermission(porta.deviceId);
      if (!granted) {
        if (!silentError) {
          Alert.alert('Permissão negada', 'Permita o acesso USB para ler o ESP32.');
        }
        return false;
      }

      const usbSerialport = await UsbSerialManager.open(porta.deviceId, {
        baudRate: BAUD_RATE,
        parity: Parity.None,
        dataBits: 8,
        stopBits: 1,
      });

      const sub = usbSerialport.onReceived((event) => {
        consumirChunkSerial(event?.data ?? event);
      });

      activeConnectionRef.current = {
        usbSerialport,
        sub,
        deviceId: porta.deviceId,
      };

      setPortName(porta.name || `ID ${porta.deviceId}`);
      setConnected(true);
      setModalVisible(false);
      return true;
    } catch (err) {
      if (!silentError) {
        Alert.alert(
          'Falha na conexão USB',
          err?.message || `Não foi possível abrir o dispositivo ${porta.deviceId}.`
        );
      }
      return false;
    }
  };

  const desconectar = async () => {
    const conn = activeConnectionRef.current;
    if (conn) {
      try {
        if (conn.sub && typeof conn.sub.remove === 'function') {
          conn.sub.remove();
        }
        if (conn.usbSerialport && typeof conn.usbSerialport.close === 'function') {
          await conn.usbSerialport.close();
        }
      } catch (e) {
        // Ignora erro ao fechar porta já removida
      }
      activeConnectionRef.current = null;
    }
    rxBufferRef.current = '';
    setConnected(false);
  };

  const processarMensagemJSON = (jsonString) => {
    try {
      const parsed = JSON.parse(jsonString);
      if (!parsed || typeof parsed !== 'object') return;

      const mesclado = {};
      Object.keys(TELEMETRIA_PADRAO).forEach((chave) => {
        mesclado[chave] = { ...TELEMETRIA_PADRAO[chave], ...(parsed[chave] || {}) };
      });
      setTelemetry(mesclado);
    } catch (e) {
      // Ignora JSON incompleto ou linha de log
    }
  };

  const enviarComandoSerial = async (comando) => {
    const conn = activeConnectionRef.current;
    if (!conn || !conn.usbSerialport || !connected) {
      throw new Error('Sem conexão serial ativa');
    }

    await conn.usbSerialport.send(stringParaHex(comando));
  };

  const resetarTrip = async (tipoTrip) => {
    const comandos = {
      A: 'RESET_TRIP_A\n',
      B: 'RESET_TRIP_B\n',
      TOTAL: 'RESET_TRIP_TOTAL\n',
    };
    const comando = comandos[tipoTrip];
    if (connected) {
      try {
        await enviarComandoSerial(comando);
        Alert.alert('Sucesso', `Comando de reset da TRIP ${tipoTrip} enviado via USB!`);
      } catch (err) {
        Alert.alert('Erro', 'Falha ao enviar comando via USB Serial.');
      }
    } else {
      Alert.alert('Aviso', 'Conecte à porta USB do veículo primeiro.');
    }
  };

  const confirmarResetTotal = () => {
    Alert.alert(
      'Zerar Trip Total?',
      'Todo o acumulado (km, litros e tempo) será apagado. Essa ação não pode ser desfeita.',
      [
        { text: 'Cancelar', style: 'cancel' },
        { text: 'ZERAR', style: 'destructive', onPress: () => resetarTrip('TOTAL') },
      ]
    );
  };

  const formatarTempo = (minutosTotais) => {
    const horas = Math.floor(minutosTotais / 60);
    const mins = Math.floor(minutosTotais % 60);
    return `${horas}h ${mins < 10 ? '0' : ''}${mins}min`;
  };

  const tripDados = activeTrip === 'A' ? telemetry.trip_a : telemetry.trip_b;
  const precoLitro = parseFloat(precoCombustivel.replace(',', '.')) || 0;
  const custoTrip = (tripDados.litros * precoLitro).toFixed(2);
  const velMediaTrip = tripDados.tempo_min > 0
    ? ((tripDados.km / (tripDados.tempo_min / 60)) || 0).toFixed(1)
    : '0.0';

  const tripTotal = telemetry.trip_total;
  const custoTotal = (tripTotal.litros * precoLitro).toFixed(2);
  const velMediaTotal = tripTotal.tempo_min > 0
    ? ((tripTotal.km / (tripTotal.tempo_min / 60)) || 0).toFixed(1)
    : '0.0';

  const renderPainelInstantaneo = (compact = false) => (
    <View style={[styles.mainCard, compact && styles.landscapeMainCard]}>
      <Text style={styles.cardSectionTitle}>PAINEL INSTANTÂNEO</Text>
      <View style={styles.speedDisplay}>
        <Text style={[styles.speedValue, compact && styles.landscapeSpeedValue]}>
          {telemetry.instantaneo.velocidade.toFixed(0)}
        </Text>
        <Text style={styles.speedUnit}>KM/H</Text>
      </View>

      <View style={[styles.instantConsumerContainer, compact && { marginTop: 4 }]}>
        <Text style={styles.instantConsumerLabel}>CONSUMO INSTANTÂNEO</Text>
        <Text style={[styles.instantConsumerValue, compact && styles.landscapeConsumerValue]}>
          {telemetry.instantaneo.cutoff
            ? '---'
            : telemetry.instantaneo.consumo.toFixed(1)}{' '}
          <Text style={styles.unitHighlight}>{telemetry.instantaneo.unidade}</Text>
        </Text>
      </View>
    </View>
  );

  const renderBlocoTanque = (compact = false) => (
    <View style={[styles.card, compact && styles.landscapeTankCard]}>
      <View style={styles.cardHeaderRow}>
        <Text style={styles.cardSectionTitle}>TANQUE & AUTONOMIA</Text>
        <Text style={styles.fuelLitresText}>
          {telemetry.tanque.litros_restantes.toFixed(1)}L / {CAPACIDADE_TANQUE_LITROS}L
        </Text>
      </View>

      <View style={[styles.gaugeBackground, compact && { height: 8, marginBottom: 8 }]}>
        <View
          style={[
            styles.gaugeFill,
            {
              width: `${Math.min(Math.max(telemetry.tanque.porcentagem, 0), 100)}%`,
              backgroundColor:
                telemetry.tanque.porcentagem <= 15 ? '#E53935' : '#FF6D00',
            },
          ]}
        />
      </View>

      <View style={styles.autonomyRow}>
        <View>
          <Text style={styles.subLabel}>NÍVEL</Text>
          <Text style={[styles.subValue, compact && { fontSize: 15 }]}>
            {telemetry.tanque.porcentagem.toFixed(0)}%
          </Text>
        </View>
        <View style={{ alignItems: 'flex-end' }}>
          <Text style={styles.subLabel}>AUTONOMIA</Text>
          <Text
            style={[
              styles.subValue,
              compact && { fontSize: 15 },
              telemetry.tanque.autonomia_km < 50 && styles.lowAutonomyText,
            ]}
          >
            {telemetry.tanque.autonomia_km.toFixed(0)} KM
          </Text>
        </View>
      </View>

      {!compact && telemetry.tanque.autonomia_km > 0 && telemetry.tanque.autonomia_km < 50 && (
        <View style={styles.alertBox}>
          <Text style={styles.alertText}>
            ⚠️ ALERTA: Autonomia baixa! Menos de 50 km restantes.
          </Text>
        </View>
      )}
    </View>
  );

  const renderGradeTrip = (compact = false) => (
    <View style={[styles.card, compact && styles.landscapeTripCard]}>
      <View style={[styles.tabSelector, compact && { marginBottom: 8, padding: 2 }]}>
        <TouchableOpacity
          style={[styles.tabButton, compact && { paddingVertical: 5 }, activeTrip === 'A' && styles.tabButtonActive]}
          onPress={() => setActiveTrip('A')}
        >
          <Text style={[styles.tabText, activeTrip === 'A' && styles.tabTextActive]}>
            TRIP A (TANQUE)
          </Text>
        </TouchableOpacity>

        <TouchableOpacity
          style={[styles.tabButton, compact && { paddingVertical: 5 }, activeTrip === 'B' && styles.tabButtonActive]}
          onPress={() => setActiveTrip('B')}
        >
          <Text style={[styles.tabText, activeTrip === 'B' && styles.tabTextActive]}>
            TRIP B (VIAGEM)
          </Text>
        </TouchableOpacity>
      </View>

      <View style={styles.gridContainer}>
        <View style={[styles.gridItem, compact && styles.landscapeGridItem]}>
          <Text style={styles.gridLabel}>DISTÂNCIA</Text>
          <Text style={[styles.gridValue, compact && { fontSize: 17 }]}>
            {tripDados.km.toFixed(1)} <Text style={styles.gridUnit}>km</Text>
          </Text>
        </View>

        <View style={[styles.gridItem, compact && styles.landscapeGridItem]}>
          <Text style={styles.gridLabel}>MÉDIA DE CONSUMO</Text>
          <Text style={[styles.gridValue, compact && { fontSize: 17 }]}>
            {tripDados.media_kml.toFixed(1)} <Text style={styles.gridUnit}>km/L</Text>
          </Text>
        </View>

        <View style={[styles.gridItem, compact && styles.landscapeGridItem]}>
          <Text style={styles.gridLabel}>TEMPO DE MOTOR</Text>
          <Text style={[styles.gridValueSmall, compact && { fontSize: 14 }]}>
            {formatarTempo(tripDados.tempo_min)}
          </Text>
        </View>

        <View style={[styles.gridItem, compact && styles.landscapeGridItem]}>
          <Text style={styles.gridLabel}>VELOCIDADE MÉDIA</Text>
          <Text style={[styles.gridValue, compact && { fontSize: 17 }]}>
            {velMediaTrip} <Text style={styles.gridUnit}>km/h</Text>
          </Text>
        </View>
      </View>

      {!compact && (
        <>
          <View style={styles.financeContainer}>
            <View style={styles.priceInputRow}>
              <Text style={styles.financeLabel}>Preço Litro (R$):</Text>
              <TextInput
                style={styles.priceInput}
                keyboardType="numeric"
                value={precoCombustivel}
                onChangeText={setPrecoCombustivel}
              />
            </View>
            <View style={{ alignItems: 'flex-end' }}>
              <Text style={styles.financeLabel}>CUSTO DA VIAGEM</Text>
              <Text style={styles.costValue}>R$ {custoTrip}</Text>
            </View>
          </View>

          <TouchableOpacity
            style={styles.resetButton}
            onPress={() => resetarTrip(activeTrip)}
          >
            <Text style={styles.resetButtonText}>ZERAR TRIP {activeTrip}</Text>
          </TouchableOpacity>
        </>
      )}

      {compact && (
        <View style={styles.landscapeActionRow}>
          <TouchableOpacity
            style={styles.landscapeTotalChip}
            onPress={() => setTotalModalVisible(true)}
          >
            <Text style={styles.landscapeTotalChipText}>
              TOTAL: {tripTotal.km.toFixed(0)} km ({tripTotal.media_kml.toFixed(1)} km/L) ›
            </Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={styles.landscapeResetChip}
            onPress={() => resetarTrip(activeTrip)}
          >
            <Text style={styles.resetButtonText}>ZERAR {activeTrip}</Text>
          </TouchableOpacity>
        </View>
      )}
    </View>
  );

  return (
    <SafeAreaView style={styles.container}>
      <StatusBar barStyle="light-content" backgroundColor="#121218" translucent={false} />

      <View style={[styles.topBar, isLandscape && styles.landscapeTopBar]}>
        <Text style={styles.appTitle}>ASTRA TRIP COMPUTER</Text>
        {telemetry.instantaneo.cutoff ? (
          <View style={styles.cutoffBadge}>
            <Text style={styles.cutoffText}>⚡ CUT-OFF</Text>
          </View>
        ) : (
          <View style={styles.statusDotContainer}>
            <View style={[styles.statusDot, connected ? styles.dotConnected : styles.dotDisconnected]} />
            <Text style={styles.statusDotText}>{connected ? 'USB ONLINE' : 'OFFLINE'}</Text>
          </View>
        )}
      </View>

      {isLandscape ? (
        <View style={styles.landscapeBody}>
          <View style={styles.landscapeLeftCol}>
            {renderPainelInstantaneo(true)}
            {renderBlocoTanque(true)}
          </View>
          <View style={styles.landscapeRightCol}>
            {renderGradeTrip(true)}
          </View>
        </View>
      ) : (
        <ScrollView contentContainerStyle={styles.scrollContent}>
          {renderPainelInstantaneo(false)}
          {renderBlocoTanque(false)}
          {renderGradeTrip(false)}

          <TouchableOpacity
            style={styles.totalOpenButton}
            onPress={() => setTotalModalVisible(true)}
            activeOpacity={0.8}
          >
            <View>
              <Text style={styles.totalOpenTitle}>📊 TRIP TOTAL (ACUMULADO)</Text>
              <Text style={styles.totalOpenSubtitle}>
                {tripTotal.km.toFixed(1)} km  •  {tripTotal.media_kml.toFixed(1)} km/L
              </Text>
            </View>
            <Text style={styles.totalOpenArrow}>›</Text>
          </TouchableOpacity>
        </ScrollView>
      )}

      <View style={[styles.bottomBarContainer, isLandscape && styles.landscapeBottomBar]}>
        <TouchableOpacity
          style={[
            styles.btBottomButton,
            isLandscape && { paddingVertical: 10 },
            connected ? styles.btBottomConnected : styles.btBottomDisconnected,
          ]}
          onPress={connected ? desconectar : abrirModalConexao}
          activeOpacity={0.8}
        >
          <Text style={styles.btBottomButtonText}>
            {connected
              ? `USB CONECTADO: ${String(portName).toUpperCase()} (DESCONECTAR)`
              : savedUsb
                ? `🔌 CONECTAR USB (${String(savedUsb.vidPid || savedUsb.name || 'SALVO').toUpperCase()})`
                : '🔌 CONECTAR USB SERIAL DO VEÍCULO'}
          </Text>
        </TouchableOpacity>
      </View>

      <Modal visible={totalModalVisible} animationType="slide" transparent={false} onRequestClose={() => setTotalModalVisible(false)}>
        <View style={styles.container}>
          <View style={styles.totalHeader}>
            <TouchableOpacity onPress={() => setTotalModalVisible(false)} style={styles.totalBackButton}>
              <Text style={styles.totalBackText}>← VOLTAR</Text>
            </TouchableOpacity>
            <Text style={styles.appTitle}>TRIP TOTAL</Text>
          </View>

          <ScrollView contentContainerStyle={styles.scrollContent}>
            <View style={styles.mainCard}>
              <Text style={styles.cardSectionTitle}>DISTÂNCIA TOTAL</Text>
              <View style={styles.speedDisplay}>
                <Text style={styles.totalDistanceValue}>{tripTotal.km.toFixed(1)}</Text>
                <Text style={styles.speedUnit}>KM</Text>
              </View>
            </View>

            <View style={styles.card}>
              <View style={styles.gridContainer}>
                <View style={styles.gridItem}>
                  <Text style={styles.gridLabel}>COMBUSTÍVEL CONSUMIDO</Text>
                  <Text style={styles.gridValue}>
                    {tripTotal.litros.toFixed(1)} <Text style={styles.gridUnit}>L</Text>
                  </Text>
                </View>

                <View style={styles.gridItem}>
                  <Text style={styles.gridLabel}>MÉDIA DE CONSUMO</Text>
                  <Text style={styles.gridValue}>
                    {tripTotal.media_kml.toFixed(1)} <Text style={styles.gridUnit}>km/L</Text>
                  </Text>
                </View>

                <View style={styles.gridItem}>
                  <Text style={styles.gridLabel}>TEMPO DE MOTOR</Text>
                  <Text style={styles.gridValueSmall}>{formatarTempo(tripTotal.tempo_min)}</Text>
                </View>

                <View style={styles.gridItem}>
                  <Text style={styles.gridLabel}>VELOCIDADE MÉDIA</Text>
                  <Text style={styles.gridValue}>
                    {velMediaTotal} <Text style={styles.gridUnit}>km/h</Text>
                  </Text>
                </View>
              </View>

              <View style={styles.financeContainer}>
                <View>
                  <Text style={styles.financeLabel}>PREÇO LITRO</Text>
                  <Text style={styles.totalPriceText}>R$ {precoLitro.toFixed(2)}</Text>
                </View>
                <View style={{ alignItems: 'flex-end' }}>
                  <Text style={styles.financeLabel}>CUSTO TOTAL</Text>
                  <Text style={styles.costValue}>R$ {custoTotal}</Text>
                </View>
              </View>

              <View style={styles.totalInfoBox}>
                <Text style={styles.totalInfoText}>
                  ℹ️ A média da Trip Total é usada para calcular a autonomia do tanque. Ao zerar, o
                  cálculo passa a usar a Trip A até acumular dados novamente.
                </Text>
              </View>

              <TouchableOpacity style={styles.resetButton} onPress={confirmarResetTotal}>
                <Text style={styles.resetButtonText}>ZERAR TRIP TOTAL</Text>
              </TouchableOpacity>
            </View>
          </ScrollView>
        </View>
      </Modal>

      <Modal visible={modalVisible} animationType="slide" transparent={true}>
        <View style={styles.modalOverlay}>
          <View style={styles.modalContent}>
            <Text style={styles.modalTitle}>USBs Conectados ({availablePorts.length})</Text>
            {savedUsb && (
              <Text style={styles.savedUsbHint}>
                Salvo: {savedUsb.name || savedUsb.vidPid || `ID ${savedUsb.deviceId}`}
              </Text>
            )}
            <ScrollView style={{ maxHeight: 320 }}>
              {availablePorts.map((item, index) => (
                <TouchableOpacity
                  key={`${String(item.id)}-${index}`}
                  style={[styles.deviceOption, item.isSaved && styles.savedDeviceOption]}
                  onPress={() => conectarDispositivo(item, { persistSelection: true })}
                >
                  <View style={styles.deviceOptionHeader}>
                    <Text style={styles.deviceName}>{item.name || 'Dispositivo USB'}</Text>
                    {item.isSaved && <Text style={styles.savedBadge}>SALVO</Text>}
                  </View>
                  <Text style={styles.deviceAddress}>
                    ID: {String(item.id)}
                    {item.deviceName ? ` • ${item.deviceName}` : ''}
                  </Text>
                </TouchableOpacity>
              ))}
            </ScrollView>
            <TouchableOpacity style={styles.closeModalButton} onPress={() => setModalVisible(false)}>
              <Text style={styles.closeModalText}>Cancelar</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0A0A0C' },
  topBar: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingTop: STATUSBAR_HEIGHT + 10,
    paddingBottom: 14,
    backgroundColor: '#121218',
    borderBottomWidth: 1,
    borderBottomColor: '#1A1A22',
  },
  landscapeTopBar: { paddingTop: 8, paddingBottom: 8 },
  appTitle: { color: '#FF6D00', fontSize: 14, fontWeight: '900', letterSpacing: 1.5 },
  statusDotContainer: { flexDirection: 'row', alignItems: 'center' },
  statusDot: { width: 8, height: 8, borderRadius: 4, marginRight: 6 },
  dotConnected: { backgroundColor: '#00E676' },
  dotDisconnected: { backgroundColor: '#FF1744' },
  statusDotText: { color: '#8E8E9A', fontSize: 10, fontWeight: 'bold' },
  cutoffBadge: { backgroundColor: '#00E676', paddingHorizontal: 10, paddingVertical: 4, borderRadius: 12 },
  cutoffText: { color: '#000', fontSize: 11, fontWeight: '900' },
  scrollContent: { padding: 16, paddingBottom: 20 },
  landscapeBody: { flex: 1, flexDirection: 'row', paddingHorizontal: 12, paddingTop: 10, paddingBottom: 6, gap: 10 },
  landscapeLeftCol: { flex: 1.15, justifyContent: 'space-between' },
  landscapeRightCol: { flex: 1.35 },
  mainCard: {
    backgroundColor: '#121218',
    borderRadius: 16,
    padding: 20,
    alignItems: 'center',
    marginBottom: 16,
    borderColor: '#FF6D00',
    borderWidth: 1,
  },
  landscapeMainCard: { flex: 1, padding: 10, marginBottom: 8, justifyContent: 'center' },
  cardSectionTitle: { color: '#8E8E9A', fontSize: 11, fontWeight: 'bold', letterSpacing: 1.5, marginBottom: 6 },
  speedDisplay: { flexDirection: 'row', alignItems: 'baseline' },
  speedValue: { color: '#FFF', fontSize: 80, fontWeight: '800', lineHeight: 85 },
  landscapeSpeedValue: { fontSize: 56, lineHeight: 60 },
  speedUnit: { color: '#FF6D00', fontSize: 18, fontWeight: 'bold', marginLeft: 8 },
  instantConsumerContainer: { marginTop: 10, alignItems: 'center' },
  instantConsumerLabel: { color: '#666', fontSize: 10, fontWeight: 'bold' },
  instantConsumerValue: { color: '#FFF', fontSize: 26, fontWeight: 'bold' },
  landscapeConsumerValue: { fontSize: 20 },
  unitHighlight: { color: '#FF6D00', fontSize: 16 },
  card: { backgroundColor: '#121218', borderRadius: 16, padding: 16, marginBottom: 16, borderColor: '#1E1E28', borderWidth: 1 },
  landscapeTankCard: { padding: 10, marginBottom: 0 },
  landscapeTripCard: { flex: 1, padding: 10, marginBottom: 0, justifyContent: 'space-between' },
  cardHeaderRow: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 8 },
  fuelLitresText: { color: '#AAA', fontSize: 12, fontWeight: 'bold' },
  gaugeBackground: { height: 12, backgroundColor: '#1E1E28', borderRadius: 6, overflow: 'hidden', marginBottom: 12 },
  gaugeFill: { height: '100%', borderRadius: 6 },
  autonomyRow: { flexDirection: 'row', justifyContent: 'space-between' },
  subLabel: { color: '#666', fontSize: 10, fontWeight: 'bold' },
  subValue: { color: '#FFF', fontSize: 18, fontWeight: 'bold' },
  lowAutonomyText: { color: '#FF1744' },
  alertBox: { backgroundColor: '#330A0A', padding: 10, borderRadius: 8, marginTop: 12, borderColor: '#FF1744', borderWidth: 1 },
  alertText: { color: '#FF5252', fontSize: 11, textAlign: 'center', fontWeight: 'bold' },
  tabSelector: { flexDirection: 'row', backgroundColor: '#1E1E28', borderRadius: 8, padding: 4, marginBottom: 16 },
  tabButton: { flex: 1, paddingVertical: 8, alignItems: 'center', borderRadius: 6 },
  tabButtonActive: { backgroundColor: '#FF6D00' },
  tabText: { color: '#888', fontSize: 12, fontWeight: 'bold' },
  tabTextActive: { color: '#FFF' },
  gridContainer: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between' },
  gridItem: { width: '48%', backgroundColor: '#181822', padding: 12, borderRadius: 10, marginBottom: 10 },
  landscapeGridItem: { padding: 8, marginBottom: 6 },
  gridLabel: { color: '#666', fontSize: 9, fontWeight: 'bold', marginBottom: 4 },
  gridValue: { color: '#FFF', fontSize: 20, fontWeight: 'bold' },
  gridValueSmall: { color: '#FFF', fontSize: 16, fontWeight: 'bold', marginTop: 2 },
  gridUnit: { color: '#FF6D00', fontSize: 12 },
  landscapeActionRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginTop: 2 },
  landscapeTotalChip: {
    flex: 1,
    backgroundColor: '#181822',
    paddingVertical: 8,
    paddingHorizontal: 10,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#FF6D00',
  },
  landscapeTotalChipText: { color: '#FF6D00', fontSize: 11, fontWeight: 'bold' },
  landscapeResetChip: {
    backgroundColor: '#2A1010',
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#D32F2F',
  },
  financeContainer: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    backgroundColor: '#181822',
    padding: 12,
    borderRadius: 10,
    marginTop: 4,
    marginBottom: 16,
  },
  financeLabel: { color: '#8E8E9A', fontSize: 10, fontWeight: 'bold' },
  priceInputRow: { flexDirection: 'row', alignItems: 'center' },
  priceInput: {
    backgroundColor: '#252533',
    color: '#FFF',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    fontSize: 14,
    fontWeight: 'bold',
    marginLeft: 8,
    width: 60,
    textAlign: 'center',
  },
  costValue: { color: '#00E676', fontSize: 18, fontWeight: 'bold' },
  resetButton: {
    backgroundColor: '#2A1010',
    paddingVertical: 12,
    borderRadius: 8,
    alignItems: 'center',
    borderColor: '#D32F2F',
    borderWidth: 1,
  },
  resetButtonText: { color: '#FF5252', fontSize: 12, fontWeight: 'bold', letterSpacing: 1 },
  bottomBarContainer: {
    backgroundColor: '#0A0A0C',
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderTopWidth: 1,
    borderTopColor: '#1A1A22',
  },
  landscapeBottomBar: { paddingHorizontal: 12, paddingVertical: 6 },
  btBottomButton: { paddingVertical: 16, borderRadius: 12, alignItems: 'center', justifyContent: 'center', elevation: 4 },
  btBottomConnected: { backgroundColor: '#1B5E20', borderColor: '#4CAF50', borderWidth: 1 },
  btBottomDisconnected: { backgroundColor: '#E65100' },
  btBottomButtonText: { color: '#FFF', fontSize: 13, fontWeight: '900', letterSpacing: 1 },
  modalOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.85)', justifyContent: 'center', padding: 20 },
  modalContent: { backgroundColor: '#121218', borderRadius: 16, padding: 20, maxHeight: '80%' },
  modalTitle: { color: '#FFF', fontSize: 18, fontWeight: 'bold', marginBottom: 6, textAlign: 'center' },
  savedUsbHint: { color: '#00E676', fontSize: 11, textAlign: 'center', marginBottom: 12, fontWeight: 'bold' },
  deviceOption: { backgroundColor: '#1E1E28', padding: 14, borderRadius: 8, marginBottom: 8, borderWidth: 1, borderColor: '#1E1E28' },
  savedDeviceOption: { borderColor: '#00E676', backgroundColor: '#132419' },
  deviceOptionHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  deviceName: { color: '#FFF', fontSize: 14, fontWeight: 'bold', flex: 1 },
  savedBadge: {
    backgroundColor: '#00E676',
    color: '#000',
    fontSize: 10,
    fontWeight: '900',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
    marginLeft: 8,
  },
  deviceAddress: { color: '#AAA', fontSize: 11, marginTop: 4 },
  closeModalButton: { marginTop: 12, padding: 12, alignItems: 'center' },
  closeModalText: { color: '#FF5252', fontWeight: 'bold' },
  totalOpenButton: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    backgroundColor: '#121218',
    borderRadius: 16,
    padding: 16,
    marginBottom: 16,
    borderColor: '#FF6D00',
    borderWidth: 1,
  },
  totalOpenTitle: { color: '#FF6D00', fontSize: 13, fontWeight: '900', letterSpacing: 1 },
  totalOpenSubtitle: { color: '#AAA', fontSize: 12, fontWeight: 'bold', marginTop: 4 },
  totalOpenArrow: { color: '#FF6D00', fontSize: 32, fontWeight: 'bold' },
  totalHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 14,
    backgroundColor: '#121218',
    borderBottomWidth: 1,
    borderBottomColor: '#1A1A22',
  },
  totalBackButton: { paddingVertical: 4, paddingRight: 12 },
  totalBackText: { color: '#FFF', fontSize: 13, fontWeight: 'bold', letterSpacing: 1 },
  totalDistanceValue: { color: '#FFF', fontSize: 64, fontWeight: '800', lineHeight: 70 },
  totalPriceText: { color: '#FFF', fontSize: 16, fontWeight: 'bold', marginTop: 2 },
  totalInfoBox: {
    backgroundColor: '#181822',
    padding: 10,
    borderRadius: 8,
    marginBottom: 16,
    borderColor: '#2A2A38',
    borderWidth: 1,
  },
  totalInfoText: { color: '#8E8E9A', fontSize: 11, lineHeight: 16 },
});