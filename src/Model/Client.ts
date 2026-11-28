class Client{

    private clientid: string;
    private clientname: string;
    private clientphone: string;
    private clientcpf: string | null;
    private clientemail: string | null;

    constructor(body: any){
        this.clientid = body.clientid;
        this.clientname = body.clientname;
        this.clientphone = body.clientphone;
        this.clientcpf = body.clientcpf ?? null;
        this.clientemail = body.clientemail ?? null;
    }

    getId(){
        return this.clientid;
    }

    getName(){
        return this.clientname;
    }

    getPhone(){
        return this.clientphone;
    }

    getCpf(){
        return this.clientcpf;
    }

    getEmail(){
        return this.clientemail;
    }

    setId(id: string){
        this.clientid = id;
    }

    setName(name: string){
        this.clientname = name;
    }

    setPhone(phone: string){
        this.clientphone = phone;
    }

    setCpf(cpf: string | null){
        this.clientcpf = cpf;
    }

    setEmail(email: string | null){
        this.clientemail = email;
    }
}

class Clients{

    private clients: Array<Client>;

    constructor(){
        this.clients = [];
    }
    
    add(client : Client){
        this.clients.push(client);
    }

    list(){
        return this.clients;
    }
}

export {Client, Clients};
