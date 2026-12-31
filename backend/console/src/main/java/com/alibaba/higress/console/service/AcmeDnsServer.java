/*
 * Copyright (c) 2022-2025 Alibaba Group Holding Ltd.
 *
 * Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except in compliance with
 * the License. You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under the License is distributed on
 * an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the License for the
 * specific language governing permissions and limitations under the License.
 */
package com.alibaba.higress.console.service;

import java.io.ByteArrayOutputStream;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketException;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

import javax.annotation.PostConstruct;
import javax.annotation.PreDestroy;
import javax.annotation.Resource;

import org.apache.commons.lang3.StringUtils;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

import lombok.extern.slf4j.Slf4j;

/**
 * Minimal authoritative DNS server for the ACME DNS-01 delegation zone, written directly on top of UDP/TCP
 * sockets with hand-crafted DNS wire-format parsing/building (no third-party DNS library).
 *
 * <p>
 * Listens on 0.0.0.0:5353 (UDP and TCP; the run script maps host port 53 to it) and serves, for the configured
 * delegation zone (default acme.sunglowsec.com):
 * </p>
 * <ul>
 * <li>{@code _acme-challenge.<zone>} TXT: the current challenge values published by {@link AcmeStateService}
 * (TTL 60, one TXT record per value so multi-domain orders validate);</li>
 * <li>the zone apex SOA/NS records pointing at {@code ns1.<zone>};</li>
 * <li>{@code ns1.<zone>} A glue when a public IP is configured;</li>
 * <li>REFUSED for anything else.</li>
 * </ul>
 *
 * <p>
 * The static codec helpers ({@link #buildQuery}, {@link #parseMessage}) are also used by
 * {@link AcmeStateService#verify()} as a tiny DNS client towards public resolvers.
 * </p>
 */
@Slf4j
@Service
public class AcmeDnsServer {

    public static final int TYPE_A = 1;
    public static final int TYPE_NS = 2;
    public static final int TYPE_CNAME = 5;
    public static final int TYPE_SOA = 6;
    public static final int TYPE_TXT = 16;
    public static final int TYPE_ANY = 255;
    public static final int CLASS_IN = 1;

    private static final int DEFAULT_PORT = 5353;
    private static final int UDP_BUFFER_SIZE = 512;
    private static final int TCP_BUFFER_SIZE = 4096;
    private static final int TCP_READ_TIMEOUT_MILLIS = 15000;
    private static final int RECORD_TTL = 60;
    private static final int FLAG_QR = 0x8000;
    private static final int FLAG_AA = 0x0400;
    private static final int FLAG_TC = 0x0200;
    private static final int FLAG_RD = 0x0100;
    private static final int OPCODE_MASK = 0x7800;
    private static final int RCODE_REFUSED = 5;
    private static final int MAX_COMPRESSION_JUMPS = 16;

    @Value("${higress.acme.dns-port:5353}")
    private int port = DEFAULT_PORT;

    private AcmeStateService acmeStateService;

    private volatile boolean running;

    private DatagramSocket udpSocket;

    private ServerSocket tcpSocket;

    private Thread udpThread;

    private Thread tcpThread;

    @Resource
    public void setAcmeStateService(AcmeStateService acmeStateService) {
        this.acmeStateService = acmeStateService;
    }

    @PostConstruct
    public void start() {
        try {
            InetAddress any = InetAddress.getByName("0.0.0.0");
            udpSocket = new DatagramSocket(port, any);
            tcpSocket = new ServerSocket(port, 50, any);
        } catch (IOException e) {
            log.error("ACME DNS server failed to bind 0.0.0.0:{} (UDP/TCP): {}. DNS-01 validation will not work "
                + "until the port is available.", port, e.getMessage());
            closeSockets();
            return;
        }
        running = true;
        udpThread = new Thread(this::udpLoop, "acme-dns-udp");
        udpThread.setDaemon(true);
        udpThread.start();
        tcpThread = new Thread(this::tcpLoop, "acme-dns-tcp");
        tcpThread.setDaemon(true);
        tcpThread.start();
        log.info("ACME DNS server listening on 0.0.0.0:{} (UDP+TCP), delegation zone {}.", port,
            acmeStateService.getDelegationZone());
    }

    @PreDestroy
    public void stop() {
        running = false;
        closeSockets();
        if (udpThread != null) {
            udpThread.interrupt();
        }
        if (tcpThread != null) {
            tcpThread.interrupt();
        }
        log.info("ACME DNS server stopped.");
    }

    public boolean isRunning() {
        return running;
    }

    private void closeSockets() {
        if (udpSocket != null) {
            udpSocket.close();
        }
        if (tcpSocket != null) {
            try {
                tcpSocket.close();
            } catch (IOException e) {
                log.debug("Failed to close ACME DNS TCP socket: {}", e.getMessage());
            }
        }
    }

    private void udpLoop() {
        byte[] buffer = new byte[UDP_BUFFER_SIZE];
        while (running) {
            DatagramPacket packet = new DatagramPacket(buffer, buffer.length);
            try {
                udpSocket.receive(packet);
                byte[] response = handle(packet.getData(), packet.getLength(), UDP_BUFFER_SIZE);
                if (response != null) {
                    udpSocket.send(new DatagramPacket(response, response.length, packet.getAddress(),
                        packet.getPort()));
                }
            } catch (SocketException e) {
                if (running) {
                    log.warn("ACME DNS UDP socket error: {}", e.getMessage());
                }
                return;
            } catch (IOException e) {
                if (running) {
                    log.warn("ACME DNS UDP loop error: {}", e.getMessage());
                }
            }
        }
    }

    private void tcpLoop() {
        while (running) {
            try {
                Socket socket = tcpSocket.accept();
                Thread worker = new Thread(() -> handleTcpConnection(socket), "acme-dns-tcp-conn");
                worker.setDaemon(true);
                worker.start();
            } catch (SocketException e) {
                if (running) {
                    log.warn("ACME DNS TCP socket error: {}", e.getMessage());
                }
                return;
            } catch (IOException e) {
                if (running) {
                    log.warn("ACME DNS TCP accept error: {}", e.getMessage());
                }
            }
        }
    }

    /**
     * TCP DNS framing: a 2-byte big-endian length prefix before each query and response.
     */
    private void handleTcpConnection(Socket socket) {
        try (Socket closeable = socket) {
            socket.setSoTimeout(TCP_READ_TIMEOUT_MILLIS);
            DataInputStream in = new DataInputStream(socket.getInputStream());
            DataOutputStream out = new DataOutputStream(socket.getOutputStream());
            while (running) {
                int length = in.readUnsignedShort();
                if (length <= 0 || length > TCP_BUFFER_SIZE) {
                    return;
                }
                byte[] query = new byte[length];
                in.readFully(query);
                byte[] response = handle(query, query.length, 0xFFFF);
                if (response == null) {
                    return;
                }
                out.writeShort(response.length);
                out.write(response);
                out.flush();
            }
        } catch (EOFException | SocketTimeoutException e) {
            // Client closed the connection or stayed idle; nothing to do.
        } catch (IOException e) {
            if (running) {
                log.debug("ACME DNS TCP connection error: {}", e.getMessage());
            }
        }
    }

    /**
     * Answer one DNS query, or return null when the datagram is not a parseable query.
     */
    private byte[] handle(byte[] data, int length, int maxResponseSize) {
        DnsMessage query = parseMessage(data, length);
        if (query == null || query.questionName == null || (query.flags & FLAG_QR) != 0) {
            return null;
        }
        String zone = normalizeName(acmeStateService.getDelegationZone());
        String qname = normalizeName(query.questionName);
        int qtype = query.questionType;
        int rcode = RCODE_REFUSED;
        ByteArrayOutputStream body = new ByteArrayOutputStream();
        writeQuestion(body, query.questionName, qtype, query.questionClass);
        int ancount = 0;
        boolean inZone = qname.equals(zone) || qname.endsWith("." + zone);
        if (query.questionClass == CLASS_IN && (query.flags & OPCODE_MASK) == 0 && inZone) {
            if (qname.equals("_acme-challenge." + zone) && (qtype == TYPE_TXT || qtype == TYPE_ANY)) {
                rcode = 0;
                for (String txt : currentTxtValues()) {
                    ancount++;
                    writeTxtRecord(body, txt);
                }
            } else if (qname.equals(zone)) {
                rcode = 0;
                if (qtype == TYPE_SOA || qtype == TYPE_ANY) {
                    ancount++;
                    writeSoaRecord(body, zone);
                }
                if (qtype == TYPE_NS || qtype == TYPE_ANY) {
                    ancount++;
                    writeNsRecord(body, zone);
                }
            } else if (qname.equals("ns1." + zone) && (qtype == TYPE_A || qtype == TYPE_ANY)) {
                rcode = 0;
                String ip = acmeStateService.getPublicIp();
                if (AcmeStateService.isIpv4(ip)) {
                    ancount++;
                    writeARecord(body, ip);
                }
            }
        }
        int flags = FLAG_QR | FLAG_AA | (query.flags & OPCODE_MASK) | (query.flags & FLAG_RD) | rcode;
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        writeHeader(out, query.id, flags, 1, ancount);
        append(out, body);
        byte[] response = out.toByteArray();
        if (response.length > maxResponseSize) {
            // Set TC and fall back to header+question so the client retries over TCP.
            ByteArrayOutputStream truncated = new ByteArrayOutputStream();
            writeHeader(truncated, query.id, flags | FLAG_TC, 1, 0);
            ByteArrayOutputStream questionOnly = new ByteArrayOutputStream();
            writeQuestion(questionOnly, query.questionName, qtype, query.questionClass);
            append(truncated, questionOnly);
            return truncated.toByteArray();
        }
        return response;
    }

    private List<String> currentTxtValues() {
        List<String> values = acmeStateService.getCurrentTxtValues();
        if (values != null && !values.isEmpty()) {
            return values;
        }
        String single = acmeStateService.getCurrentTxt();
        return StringUtils.isNotBlank(single) ? Collections.singletonList(single) : Collections.<String>emptyList();
    }

    // ---------------------------------------------------------------------
    // DNS wire-format building
    // ---------------------------------------------------------------------

    private static void writeHeader(ByteArrayOutputStream out, int id, int flags, int qdcount, int ancount) {
        writeU16(out, id);
        writeU16(out, flags);
        writeU16(out, qdcount);
        writeU16(out, ancount);
        writeU16(out, 0);
        writeU16(out, 0);
    }

    private static void writeQuestion(ByteArrayOutputStream out, String name, int type, int clazz) {
        writeName(out, name);
        writeU16(out, type);
        writeU16(out, clazz);
    }

    /**
     * All answers share the question name, which starts at offset 12; use a compression pointer to it.
     */
    private static void writeAnswerName(ByteArrayOutputStream out) {
        out.write(0xC0);
        out.write(0x0C);
    }

    private static void writeRecordHead(ByteArrayOutputStream out, int type, int ttl, int rdlength) {
        writeAnswerName(out);
        writeU16(out, type);
        writeU16(out, CLASS_IN);
        writeU32(out, ttl);
        writeU16(out, rdlength);
    }

    private static void writeTxtRecord(ByteArrayOutputStream out, String value) {
        byte[] text = value.getBytes(StandardCharsets.US_ASCII);
        ByteArrayOutputStream rdata = new ByteArrayOutputStream();
        int offset = 0;
        while (offset < text.length) {
            int chunk = Math.min(255, text.length - offset);
            rdata.write(chunk);
            rdata.write(text, offset, chunk);
            offset += chunk;
        }
        writeRecordHead(out, TYPE_TXT, RECORD_TTL, rdata.size());
        append(out, rdata);
    }

    private static void writeNsRecord(ByteArrayOutputStream out, String zone) {
        ByteArrayOutputStream rdata = new ByteArrayOutputStream();
        writeName(rdata, "ns1." + zone);
        writeRecordHead(out, TYPE_NS, RECORD_TTL, rdata.size());
        append(out, rdata);
    }

    private static void writeSoaRecord(ByteArrayOutputStream out, String zone) {
        ByteArrayOutputStream rdata = new ByteArrayOutputStream();
        writeName(rdata, "ns1." + zone);
        writeName(rdata, "hostmaster." + zone);
        writeU32(rdata, 1L);
        writeU32(rdata, 3600L);
        writeU32(rdata, 600L);
        writeU32(rdata, 86400L);
        writeU32(rdata, RECORD_TTL);
        writeRecordHead(out, TYPE_SOA, RECORD_TTL, rdata.size());
        append(out, rdata);
    }

    private static void writeARecord(ByteArrayOutputStream out, String ip) {
        String[] parts = ip.split("\\.");
        ByteArrayOutputStream rdata = new ByteArrayOutputStream();
        for (String part : parts) {
            rdata.write(Integer.parseInt(part));
        }
        writeRecordHead(out, TYPE_A, RECORD_TTL, rdata.size());
        append(out, rdata);
    }

    /**
     * ByteArrayOutputStream.writeTo declares IOException but never throws for an in-memory target.
     */
    private static void append(ByteArrayOutputStream target, ByteArrayOutputStream source) {
        try {
            source.writeTo(target);
        } catch (IOException e) {
            throw new IllegalStateException("Failed to assemble the DNS response.", e);
        }
    }

    private static void writeName(ByteArrayOutputStream out, String name) {
        String normalized = normalizeName(name);
        if (!normalized.isEmpty()) {
            for (String label : normalized.split("\\.")) {
                byte[] bytes = label.getBytes(StandardCharsets.US_ASCII);
                out.write(bytes.length);
                out.write(bytes, 0, bytes.length);
            }
        }
        out.write(0);
    }

    private static void writeU16(ByteArrayOutputStream out, int value) {
        out.write((value >>> 8) & 0xFF);
        out.write(value & 0xFF);
    }

    private static void writeU32(ByteArrayOutputStream out, long value) {
        out.write((int)((value >>> 24) & 0xFF));
        out.write((int)((value >>> 16) & 0xFF));
        out.write((int)((value >>> 8) & 0xFF));
        out.write((int)(value & 0xFF));
    }

    // ---------------------------------------------------------------------
    // DNS wire-format parsing (shared with the verification mini-client)
    // ---------------------------------------------------------------------

    /**
     * Build a standard recursive query (RD=1) for the given name and type.
     */
    public static byte[] buildQuery(int id, String name, int type) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        writeHeader(out, id, FLAG_RD, 1, 0);
        writeQuestion(out, name, type, CLASS_IN);
        return out.toByteArray();
    }

    /**
     * Parse a DNS message (header, first question and answer records); returns null when malformed.
     */
    public static DnsMessage parseMessage(byte[] data, int length) {
        if (data == null || length < 12) {
            return null;
        }
        try {
            int id = readU16(data, 0);
            int flags = readU16(data, 2);
            int qdcount = readU16(data, 4);
            int ancount = readU16(data, 6);
            int[] pos = {12};
            String questionName = null;
            int questionType = 0;
            int questionClass = 0;
            if (qdcount > 0) {
                questionName = readName(data, pos, length);
                questionType = readU16(data, pos, length);
                questionClass = readU16(data, pos, length);
            }
            List<DnsAnswer> answers = new ArrayList<>();
            for (int i = 0; i < ancount; i++) {
                String name = readName(data, pos, length);
                int type = readU16(data, pos, length);
                readU16(data, pos, length);
                long ttl = readU32(data, pos, length);
                int rdlength = readU16(data, pos, length);
                int rdataStart = pos[0];
                if (rdataStart + rdlength > length) {
                    return null;
                }
                String value = decodeRdata(data, rdataStart, rdlength, length, type);
                pos[0] = rdataStart + rdlength;
                answers.add(new DnsAnswer(name, type, ttl, value));
            }
            return new DnsMessage(id, flags, questionName, questionType, questionClass, answers);
        } catch (IOException | RuntimeException e) {
            return null;
        }
    }

    private static String decodeRdata(byte[] data, int rdataStart, int rdlength, int length, int type)
        throws IOException {
        int[] pos = {rdataStart};
        int end = rdataStart + rdlength;
        if (type == TYPE_TXT) {
            StringBuilder text = new StringBuilder();
            while (pos[0] < end) {
                int chunk = data[pos[0]] & 0xFF;
                pos[0]++;
                if (pos[0] + chunk > end) {
                    throw new IOException("Truncated TXT rdata.");
                }
                text.append(new String(data, pos[0], chunk, StandardCharsets.US_ASCII));
                pos[0] += chunk;
            }
            return text.toString();
        }
        if (type == TYPE_CNAME || type == TYPE_NS) {
            return readName(data, pos, length);
        }
        if (type == TYPE_A && rdlength == 4) {
            return (data[rdataStart] & 0xFF) + "." + (data[rdataStart + 1] & 0xFF) + "."
                + (data[rdataStart + 2] & 0xFF) + "." + (data[rdataStart + 3] & 0xFF);
        }
        if (type == TYPE_SOA) {
            String mname = readName(data, pos, length);
            String rname = readName(data, pos, length);
            long serial = readU32(data, pos, length);
            return mname + " " + rname + " " + serial;
        }
        return null;
    }

    /**
     * Read a possibly compressed domain name; pos[0] is advanced past the name in the original stream.
     */
    private static String readName(byte[] data, int[] pos, int length) throws IOException {
        StringBuilder name = new StringBuilder();
        int cursor = pos[0];
        int endOffset = -1;
        int jumps = 0;
        while (true) {
            if (cursor < 0 || cursor >= length) {
                throw new IOException("Bad DNS name offset.");
            }
            int labelLength = data[cursor] & 0xFF;
            if (labelLength == 0) {
                cursor++;
                break;
            }
            if ((labelLength & 0xC0) == 0xC0) {
                if (cursor + 1 >= length) {
                    throw new IOException("Truncated DNS compression pointer.");
                }
                int pointer = ((labelLength & 0x3F) << 8) | (data[cursor + 1] & 0xFF);
                if (endOffset < 0) {
                    endOffset = cursor + 2;
                }
                if (++jumps > MAX_COMPRESSION_JUMPS) {
                    throw new IOException("Too many DNS compression pointers.");
                }
                cursor = pointer;
                continue;
            }
            if ((labelLength & 0xC0) != 0) {
                throw new IOException("Unsupported DNS label type.");
            }
            if (cursor + 1 + labelLength > length) {
                throw new IOException("Truncated DNS label.");
            }
            if (name.length() > 0) {
                name.append('.');
            }
            name.append(new String(data, cursor + 1, labelLength, StandardCharsets.US_ASCII));
            cursor += 1 + labelLength;
        }
        pos[0] = endOffset >= 0 ? endOffset : cursor;
        return name.toString();
    }

    private static int readU16(byte[] data, int offset) throws IOException {
        if (offset + 2 > data.length) {
            throw new IOException("Truncated DNS message.");
        }
        return ((data[offset] & 0xFF) << 8) | (data[offset + 1] & 0xFF);
    }

    private static int readU16(byte[] data, int[] pos, int length) throws IOException {
        if (pos[0] + 2 > length) {
            throw new IOException("Truncated DNS message.");
        }
        int value = ((data[pos[0]] & 0xFF) << 8) | (data[pos[0] + 1] & 0xFF);
        pos[0] += 2;
        return value;
    }

    private static long readU32(byte[] data, int[] pos, int length) throws IOException {
        if (pos[0] + 4 > length) {
            throw new IOException("Truncated DNS message.");
        }
        long value = 0;
        for (int i = 0; i < 4; i++) {
            value = (value << 8) | (data[pos[0] + i] & 0xFF);
        }
        pos[0] += 4;
        return value;
    }

    private static String normalizeName(String name) {
        String normalized = StringUtils.lowerCase(StringUtils.trimToEmpty(name));
        while (normalized.endsWith(".")) {
            normalized = normalized.substring(0, normalized.length() - 1);
        }
        return normalized;
    }

    /**
     * A parsed DNS message: header fields, the first question and the decoded answer records.
     */
    public static final class DnsMessage {

        public final int id;
        public final int flags;
        public final String questionName;
        public final int questionType;
        public final int questionClass;
        public final List<DnsAnswer> answers;

        private DnsMessage(int id, int flags, String questionName, int questionType, int questionClass,
            List<DnsAnswer> answers) {
            this.id = id;
            this.flags = flags;
            this.questionName = questionName;
            this.questionType = questionType;
            this.questionClass = questionClass;
            this.answers = answers;
        }
    }

    /**
     * A decoded answer record. {@code value} carries the TXT text, the CNAME/NS target name, the A address
     * or a SOA summary depending on {@code type}.
     */
    public static final class DnsAnswer {

        public final String name;
        public final int type;
        public final long ttl;
        public final String value;

        private DnsAnswer(String name, int type, long ttl, String value) {
            this.name = name;
            this.type = type;
            this.ttl = ttl;
            this.value = value;
        }
    }
}
